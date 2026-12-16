// WebSocket 实时事件长连接服务，负责鉴权建连、心跳保活、指数退避重连、输入状态节流及服务端跨实例 Broker 状态监控。
// 通过连接代际号 `_generation` 与 `TokenStore.revision` 双重约束屏蔽陈旧连接回调，并在会话变更或断连恢复时向下游广播恢复信号。

import 'dart:async';
import 'dart:convert';

import 'package:web_socket_channel/web_socket_channel.dart';

import '../../../core/auth/token_store.dart';
import '../../../core/config/app_config.dart';

/// 实时事件监听回调签名，接收解码后的 JSON 事件对象。
typedef RealtimeListener = void Function(Map<String, dynamic> event);

/// 订阅就绪通知载荷：`generation` 为连接代际，`transport` 为 `true` 表示 WS 传输建连完成、`false` 表示远端 Broker 订阅恢复。
typedef SubscriptionReady = ({int generation, bool transport});

/// 服务端分布式事件总线（Remote Broker）的远端同步状态。
enum RemoteEvents { unknown, connecting, connected, unavailable }

/// JavaScript 最大安全整数上限（`2^53 - 1`），用于校验用户 ID 与时间戳字段范围。
const _maxSafeInteger = 9007199254740991;

/// 聊天输入状态事件（`typing_start`/`typing_stop`）的发送节流冷却间隔。
const chatTypingInterval = Duration(milliseconds: 1200);

/// 从 JWT `accessToken` 的载荷段解析当前用户 `userId`（仅本地解码比对，不承担验签职责）。
/// 当令牌段数异常、Base64/JSON 解析失败或 `userId` 不在安全正整数范围内时返回 `null`。
int? realtimeUserIdFromAccessToken(String token) {
  final parts = token.split('.');
  if (parts.length != 3) return null;
  try {
    final claims = jsonDecode(
      utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))),
    );
    final userId = claims is Map<String, dynamic> ? claims['userId'] : null;
    return userId is int && userId > 0 && userId <= _maxSafeInteger
        ? userId
        : null;
  } on FormatException {
    return null;
  }
}

/// 应用全局 WebSocket 实时通道管理器，向上层提供事件分发、连接态流、Broker 健康状态流与断线恢复信号流。
class RealtimeService {
  /// 构造实时连接服务；支持注入自定义 `channelFactory` 以便单元测试模拟 WebSocket 行为。
  RealtimeService({
    required this.config,
    required this.tokenStore,
    WebSocketChannel Function(Uri)? channelFactory,
  }) : _channelFactory = channelFactory ?? WebSocketChannel.connect,
       _endpointRevision = tokenStore.endpointRevision {
    _stopSessionListener = tokenStore.listenSessionChanges(_onSessionChange);
  }

  final AppConfig config;
  final TokenStore tokenStore;

  /// 服务实例化时锁定的后端端点版本号，若全局端点切换则禁止再沿用旧配置建连。
  final int _endpointRevision;
  final WebSocketChannel Function(Uri) _channelFactory;

  WebSocketChannel? _channel;
  StreamSubscription<dynamic>? _sub;
  Timer? _pingTimer;
  Timer? _reconnectTimer;

  /// 按事件类型（`typing_start` / `typing_stop`）分别维护的发送冷却定时器。
  final _typingCooldowns = <String, Timer>{};

  /// 标记调用方是否期望保持在线（仅 `connect()` 置真、`disconnect()` 置假）。
  bool _shouldReconnect = false;

  /// 每次建连、断连或重连排期递增的代际编号，用于隔离过期异步任务与延迟回调。
  int _generation = 0;

  /// 当前底层 `_channel` 建立时绑定的 `tokenStore.revision`。
  int? _channelRevision;
  int _reconnectAttempts = 0;
  bool _ready = false;
  bool _disposed = false;

  /// 标记连接或远端 Broker 曾中断，下次恢复至 `RemoteEvents.connected` 时需向业务层发出恢复事件。
  bool _needsRecovery = false;
  bool _connectedBefore = false;

  /// 标记仅远端 Broker 曾出现中断，恢复后需补发 `transport: false` 的 `subscriptionReady` 信号。
  bool _brokerInterrupted = false;
  late final void Function() _stopSessionListener;

  /// 合并同一会话版本下并发 `connect()` 调用的在途建连 Future。
  Future<void>? _opening;
  int? _openingRevision;
  int _sessionRevision = -1;

  /// 当会话切换中被迫断开旧连接时设为 `true`，待切换完成后自动以新会话重连。
  bool _resumeAfterSessionChange = false;
  RemoteEvents _remoteEvents = RemoteEvents.unknown;
  final _statusCtl = StreamController<RemoteEvents>.broadcast();
  final _recoveryCtl = StreamController<int>.broadcast();

  /// 使用 `sync: true` 确保下游控制器在通道刚就绪且尚未恢复消息消费前即收到同步就绪信号。
  final _subscriptionReady = StreamController<SubscriptionReady>.broadcast(
    sync: true,
  );
  int _recoveryRevision = 0;
  final Set<RealtimeListener> _listeners = {};
  final StreamController<bool> _connectedCtl =
      StreamController<bool>.broadcast();

  /// WebSocket 传输层在线状态变化广播流。
  Stream<bool> get connection => _connectedCtl.stream;

  /// 服务端远端事件总线（Broker）健康状态变化广播流。
  Stream<RemoteEvents> get remoteStatus => _statusCtl.stream;

  /// 断线或 Broker 中断后恢复完成时递增发布的恢复序号流，驱动各页面补拉缺失数据。
  Stream<int> get recovery => _recoveryCtl.stream;

  /// 传输握手或 Broker 订阅就绪信号流，供未读汇总等对漏消息敏感的模块触发同步。
  // A restored transport or broker subscription can have missed user events.
  Stream<SubscriptionReady> get subscriptionReady => _subscriptionReady.stream;

  /// 当前连接代际编号，用于下游将就绪信号与自身请求关联去重。
  int get connectionGeneration => _generation;

  /// 当前远端 Broker 状态；若底层连接未就绪则统一对外暴露 `RemoteEvents.unknown`。
  RemoteEvents get remoteEvents =>
      isConnected ? _remoteEvents : RemoteEvents.unknown;

  /// 当前连接是否完全可用：通道已就绪、未处于会话切换中，且通道会话版本与当前令牌一致。
  bool get isConnected =>
      _ready &&
      _channel != null &&
      _channelRevision == tokenStore.revision &&
      !tokenStore.isSessionChanging &&
      _shouldReconnect;

  /// 建立或复用当前会话的 WebSocket 连接；同会话并发调用会复用在途 `_opening` Future。
  Future<void> connect() async {
    // 服务已销毁、正处于会话切换期或后端端点已变更时拒绝建连。
    if (_disposed ||
        tokenStore.isSessionChanging ||
        _endpointRevision != tokenStore.endpointRevision) {
      return;
    }
    _shouldReconnect = true;
    if (isConnected) return;
    // 若当前会话已有建连流程在途，直接等待其完成以避免重复打开多条连接。
    if (_openingRevision == tokenStore.revision && _opening != null) {
      await _opening;
      return;
    }
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    final opening = _open(++_generation);
    _opening = opening;
    _openingRevision = tokenStore.revision;
    _sessionRevision = tokenStore.revision;
    try {
      await opening;
    } finally {
      if (identical(_opening, opening)) {
        _opening = null;
        _openingRevision = null;
      }
    }
  }

  /// 响应 `TokenStore` 会话变更：切换开始时断开旧账号连接，切换结束后若原处于在线意图则自动以新令牌重连。
  void _onSessionChange() {
    if (_shouldReconnect && _sessionRevision != tokenStore.revision) {
      final resume = tokenStore.isSessionChanging;
      unawaited(disconnect());
      _resumeAfterSessionChange = resume;
    }
    if (_resumeAfterSessionChange && !tokenStore.isSessionChanging) {
      _resumeAfterSessionChange = false;
      unawaited(connect());
    }
  }

  /// 彻底释放实时服务资源：注销监听、清空订阅者、断开连接并关闭所有广播流控制器。
  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    _stopSessionListener();
    _listeners.clear();
    await disconnect();
    await Future.wait([
      _connectedCtl.close(),
      _statusCtl.close(),
      _recoveryCtl.close(),
      _subscriptionReady.close(),
    ]);
  }

  /// 主动断开连接并停止自动重连，同时递增 `_generation` 使所有在途握手与定时回调立即失效。
  Future<void> disconnect() {
    _shouldReconnect = false;
    _resumeAfterSessionChange = false;
    ++_generation;
    _opening = null;
    _openingRevision = null;
    _needsRecovery = false;
    _connectedBefore = false;
    _reconnectAttempts = 0;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    return _releaseChannel();
  }

  /// 清理当前底层 WebSocket 通道、心跳、输入节流定时器并重置远端事件状态。
  Future<void> _releaseChannel() async {
    _pingTimer?.cancel();
    _pingTimer = null;
    for (final cooldown in _typingCooldowns.values) {
      cooldown.cancel();
    }
    _typingCooldowns.clear();
    final subscription = _sub, channel = _channel;
    final wasReady = _ready;
    _sub = null;
    _channel = null;
    _channelRevision = null;
    _ready = false;
    _brokerInterrupted = false;
    _setRemoteEvents(RemoteEvents.unknown);
    if (wasReady) _connectedCtl.add(false);
    try {
      await subscription?.cancel();
    } catch (_) {
      // The transport may already have failed.
    }
    try {
      await channel?.sink.close();
    } catch (_) {}
  }

  /// 注册全局实时事件监听器。
  void addListener(RealtimeListener listener) {
    _listeners.add(listener);
  }

  /// 注销已注册的实时事件监听器。
  void removeListener(RealtimeListener listener) {
    _listeners.remove(listener);
  }

  /// 序列化并发送一条 JSON 实时消息；若发送抛错则立即触发当前代际的断线重连流程。
  bool send(Map<String, dynamic> payload) {
    final channel = _channel;
    if (channel == null || !isConnected) return false;
    final frame = jsonEncode(payload);
    try {
      channel.sink.add(frame);
      return true;
    } catch (_) {
      _scheduleReconnect(_generation, tokenStore.revision, channel);
      return false;
    }
  }

  /// 按 `chatTypingInterval` 节流发送 `typing_start`/`typing_stop` 输入提示事件，防止高频击键刷屏。
  bool sendTyping(Map<String, dynamic> payload) {
    final type = payload['type'];
    if (type is! String ||
        (type != 'typing_start' && type != 'typing_stop') ||
        _typingCooldowns.containsKey(type) ||
        !send(payload)) {
      return false;
    }
    if (isConnected) {
      _typingCooldowns[type] = Timer(
        chatTypingInterval,
        () => _typingCooldowns.remove(type),
      );
    }
    return true;
  }

  /// 判断给定 `(generation, revision)` 组合是否仍对应当前活跃连接意图与会话版本。
  bool _isCurrent(int generation, int revision) =>
      _shouldReconnect &&
      !tokenStore.isSessionChanging &&
      generation == _generation &&
      revision == tokenStore.revision;

  /// 执行实际 WebSocket 建连与 10 秒握手等待；先暂停消息流待 `channel.ready` 就绪后再恢复分发，并启动 25 秒心跳。
  Future<void> _open(int generation) async {
    final revision = tokenStore.revision;
    WebSocketChannel? openingChannel;
    try {
      final pair = await tokenStore.read();
      if (!_isCurrent(generation, revision) ||
          pair == null ||
          pair.accessToken.isEmpty) {
        return;
      }
      final userId = realtimeUserIdFromAccessToken(pair.accessToken);
      final base = config.wsBaseUrl;
      final separator = base.endsWith('/') ? '' : '/';
      final url =
          '$base${separator}_ws?token=${Uri.encodeQueryComponent(pair.accessToken)}';
      final channel = _channelFactory(Uri.parse(url));
      openingChannel = channel;
      _channel = channel;
      _channelRevision = revision;
      bool active() =>
          _isCurrent(generation, revision) && identical(_channel, channel);
      final ready = channel.ready.timeout(const Duration(seconds: 10));
      // 先挂载流监听并立即暂停，既避免握手瞬间丢帧，又保证在 `_ready` 置真与就绪通知完成前不提前消费消息。
      final subscription = channel.stream.listen(
        (raw) {
          if (active() && _ready) _onMessage(raw, userId, active);
        },
        onError: (_) => _scheduleReconnect(generation, revision, channel),
        onDone: () => _scheduleReconnect(generation, revision, channel),
        cancelOnError: true,
      );
      _sub = subscription;
      subscription.pause();
      await ready;
      if (!active()) return;
      _ready = true;
      // 先同步通知传输就绪，再恢复消息流，确保订阅者能在首条业务事件到达前完成状态衔接。
      _subscriptionReady.add((generation: generation, transport: true));
      _connectedBefore = true;
      _reconnectAttempts = 0;
      _connectedCtl.add(true);
      subscription.resume();
      // 每 25 秒发送应用层心跳 ping 以维持代理与服务端活跃连接。
      _pingTimer = Timer.periodic(const Duration(seconds: 25), (_) {
        if (_isCurrent(generation, revision) && identical(_channel, channel)) {
          send({'type': 'ping', 'timestamp': DateTime.now().toIso8601String()});
        }
      });
    } catch (_) {
      _scheduleReconnect(generation, revision, openingChannel);
    }
  }

  /// 更新远端 Broker 状态并在发生变化时向 `remoteStatus` 流去重广播。
  void _setRemoteEvents(RemoteEvents value) {
    if (_remoteEvents == value) return;
    _remoteEvents = value;
    _statusCtl.add(value);
  }

  /// 解析入站文本帧：拦截并严格校验 `realtime_status` 系统帧与 `pong` 心跳，其余业务事件安全分发给所有监听器。
  void _onMessage(dynamic raw, int? userId, bool Function() active) {
    if (raw is! String) return;
    try {
      final data = jsonDecode(raw);
      if (data is Map<String, dynamic>) {
        final payload = data['data'];
        // 处理服务端分布式 Broker 健康状态帧，严格核验结构字段与当前令牌 `userId` 归属。
        if (payload is Map<String, dynamic> &&
            payload['code'] == 'realtime_status') {
          final timestamp = data['timestamp'];
          final server = payload['server_id'];
          if (data.length != 3 ||
              data['type'] != 'system_notification' ||
              timestamp is! int ||
              timestamp < 0 ||
              timestamp > _maxSafeInteger ||
              payload.length != 5 ||
              userId == null ||
              payload['user_id'] is! int ||
              payload['user_id'] != userId ||
              payload['local_presence'] != true ||
              server is! String ||
              server.trim().isEmpty) {
            return;
          }
          final state = switch (payload['remote_events']) {
            'connecting' => RemoteEvents.connecting,
            'connected' => RemoteEvents.connected,
            'unavailable' => RemoteEvents.unavailable,
            _ => null,
          };
          if (state == null) return;
          // 远端 Broker 掉线或由已连退回重连中时，记录中断标记以便恢复后触发全量补偿拉取。
          if (state == RemoteEvents.unavailable ||
              (state == RemoteEvents.connecting &&
                  _remoteEvents == RemoteEvents.connected)) {
            _needsRecovery = true;
            _brokerInterrupted = true;
          }
          _setRemoteEvents(state);
          if (state == RemoteEvents.connected && _brokerInterrupted) {
            _brokerInterrupted = false;
            _subscriptionReady.add((generation: _generation, transport: false));
          }
          if (state == RemoteEvents.connected && _needsRecovery) {
            _needsRecovery = false;
            _recoveryCtl.add(++_recoveryRevision);
          }
          return;
        }
        if (data['type'] == 'pong') return;
        // 遍历监听器快照并在每次回调前复检 `active()`，避免某监听器触发断连或增删监听导致并发异常。
        for (final listener in List.of(_listeners)) {
          if (!active()) return;
          try {
            listener(data);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  /// 释放故障通道并按指数退避（500ms 起，最高 30s）排期重连；若此前已建连过则置位 `_needsRecovery`。
  void _scheduleReconnect(
    int generation,
    int revision, [
    WebSocketChannel? channel,
  ]) {
    if (!_isCurrent(generation, revision) ||
        (channel != null && !identical(_channel, channel))) {
      return;
    }
    // 仅在历史上至少成功建连过一次的情况下标记需要数据恢复，避免首次冷启动失败误发恢复信号。
    _needsRecovery |= _connectedBefore;
    final retryGeneration = ++_generation;
    unawaited(_releaseChannel());
    _reconnectAttempts += 1;
    // 退避公式：500ms * 2^attempt，左移指数封顶 6 并钳位在 [500ms, 30000ms] 区间。
    final delay = Duration(
      milliseconds: (500 * (1 << (_reconnectAttempts.clamp(0, 6)))).clamp(
        500,
        30000,
      ),
    );
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(delay, () {
      _reconnectTimer = null;
      if (_isCurrent(retryGeneration, revision)) {
        _opening = null;
        _openingRevision = null;
        unawaited(connect());
      }
    });
  }
}
