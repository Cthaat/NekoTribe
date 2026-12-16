// 聊天页面实时通道与登录会话代际绑定器。
// 统一管理 `RealtimeService` 监听、群频道房间加入/离开、断线恢复回调及 `TokenStore` 会话切换重置流程。
// 通过单调递增的 `_generation` 与 `tokenStore.revision` 校验，阻断跨账号、切路由或旧连接产生的过期回调。

import 'dart:async';

import '../../../core/auth/token_store.dart';
import '../../realtime/data/realtime_service.dart';

/// Binds an active chat route to its current endpoint and token revision.
/// 将活跃的聊天页面绑定到当前实时连接实例与认证会话版本，保证频道订阅与页面状态一致性。
class ChatRealtimeBinding {
  ChatRealtimeBinding({
    required this.tokenStore,
    required this.onEvent,
    required this.onReset,
    required this.onReload,
    this.channelId,
  }) : _sessionRevision = tokenStore.revision {
    _stopSessionListener = tokenStore.listenSessionChanges(_onSessionChange);
  }

  final TokenStore tokenStore;
  /// 常规业务实时事件回调（已过滤频道就绪系统回执）。
  final RealtimeListener onEvent;
  /// 上下文失效（换服务、换路由、切账号）时的页面状态清空回调。
  final void Function() onReset;
  /// 通道就绪、重连恢复或绑定完成后的页面数据重载回调。
  final void Function() onReload;
  /// 当前绑定的频道 ID；私信页或聊天主页为 `null`。
  int? channelId;
  int _sessionRevision;
  late final void Function() _stopSessionListener;
  RealtimeService? _service;
  RealtimeListener? _listener;
  StreamSubscription<RemoteEvents>? _status;
  StreamSubscription<int>? _recovery;
  /// 是否已向服务端发送过当前频道的 `chat_join_channel`。
  bool _joined = false;
  /// 是否正在等待会话切换过渡完成（`isSessionChanging == false`）后再重绑。
  bool _waitingForSession = false;
  /// 单调递增绑定代际，每次 `_detach()` 自增以使旧闭包立即失效。
  int _generation = 0;

  /// 捕获当前绑定代际与 Token 版本，返回用于校验异步回调是否仍归属当前上下文的断言闭包。
  bool Function() capture() {
    final generation = _generation;
    final revision = tokenStore.revision;
    return () =>
        _service != null &&
        _generation == generation &&
        tokenStore.revision == revision &&
        !tokenStore.isSessionChanging;
  }

  /// 仅在当前上下文有效时，通过已绑定实时服务发送“正在输入”事件。
  bool sendTyping(Map<String, dynamic> event) =>
      capture()() && _service!.sendTyping(event);

  /// 绑定（或替换）`RealtimeService`，注册事件/状态/重连恢复订阅并同步频道加入态。
  void bind(RealtimeService service) {
    final replacing = _service != null;
    _detach();
    if (replacing) onReset();
    _service = service;
    final current = capture();
    // 根据连接状态维护频道加入标记：进入 unknown 视为失联重置，连接可用时补发 join。
    void syncChannel() {
      if (!current()) return;
      if (service.remoteEvents == RemoteEvents.unknown) {
        _joined = false;
      } else if (!_joined && channelId != null) {
        _joined = _sendChannel(service, 'chat_join_channel');
      }
    }

    _listener = (event) {
      if (!current()) return;
      final data = event['data'];
      // 拦截当前频道的 room 就绪确认事件，触发全量补齐拉取以防入房前漏消息。
      if (event['type'] == 'system_notification' &&
          data is Map &&
          data['code'] == 'chat_channel_ready') {
        final channel = channelId;
        if (_joined &&
            channel != null &&
            data['channel_id'] == channel &&
            data['room'] == 'chat:channel:$channel') {
          onReload();
        }
        return;
      }
      onEvent(event);
    };
    service.addListener(_listener!);
    _status = service.remoteStatus.listen((state) {
      if (!current()) return;
      if (state == RemoteEvents.unknown) _joined = false;
      syncChannel();
    });
    // 断线重连并恢复 connected 后触发页面补拉，弥合离线期间丢失的推送。
    _recovery = service.recovery.listen((_) {
      if (current() && service.remoteEvents == RemoteEvents.connected) {
        onReload();
      }
    });
    unawaited(service.connect().then((_) => syncChannel()));
    if (replacing && current()) onReload();
  }

  /// 切换当前页面绑定的频道路由：先离开旧频道并重置页面，再按新 `nextChannelId` 重绑并重载。
  void changeRoute({int? nextChannelId}) {
    final service = _service;
    if (service == null) return;
    _detach();
    channelId = nextChannelId;
    onReset();
    bind(service);
    if (capture()()) onReload();
  }

  /// 发送频道加入或离开控制指令，返回实时服务是否成功投递。
  bool _sendChannel(RealtimeService service, String type) {
    return service.send({
      'type': type,
      'data': {'channelId': channelId},
    });
  }

  /// 响应登录态变化：版本变更时先解绑并清空页面，待切换稳定后再经微任务重新绑定。
  void _onSessionChange() {
    final service = _service;
    if (service == null) return;
    if (_sessionRevision != tokenStore.revision) {
      _sessionRevision = tokenStore.revision;
      _waitingForSession = true;
      _detach();
      // 保留 _service 引用以便会话切换完成后自动重绑同一实例。
      _service = service;
      onReset();
    }
    if (_waitingForSession && !tokenStore.isSessionChanging) {
      _waitingForSession = false;
      final current = capture();
      // 延后到微任务执行重绑，确保 TokenStore 与下游依赖完成本轮同步通知。
      scheduleMicrotask(() {
        if (current()) bind(service);
      });
    }
  }

  /// 解绑当前实时连接：递增代际使旧闭包失效，必要时离开已加入频道并取消所有流订阅。
  void _detach() {
    _generation++;
    final service = _service;
    final listener = _listener;
    if (service != null && listener != null) {
      if (_joined) _sendChannel(service, 'chat_leave_channel');
      service.removeListener(listener);
    }
    _joined = false;
    _listener = null;
    _service = null;
    unawaited(_status?.cancel());
    unawaited(_recovery?.cancel());
    _status = null;
    _recovery = null;
  }

  /// 页面销毁时注销会话监听并清理全部实时订阅资源。
  void dispose() {
    _stopSessionListener();
    _detach();
  }
}
