// 单通话全局状态控制器（ChangeNotifier）。
// 串联实时 WebSocket 信令（`RealtimeService`）、ICE 配置接口与 WebRTC 媒体层（`CallMediaSession`），
// 管理主叫呼出、被叫接听/拒接/多端抢答（`answeredElsewhere`）、SDP 串行协商、
// 早到媒体信令与远端 ICE 缓冲、本地 ICE 75ms 批量发送，以及会话切换与断网时的全量资源回收。

import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:uuid/uuid.dart';

import '../../../core/auth/token_store.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/call_media.dart';
import '../data/call_signaling.dart';

/// 活跃通话所处的生命周期阶段。
enum CallPhase { incoming, preparing, ringing, connecting, connected }

/// 通话结束或未能建立时的最终归因结果，用于浮层结果提示。
enum CallOutcome {
  rejected,
  timeout,
  busy,
  unavailable,
  disconnected,
  ended,
  answeredElsewhere,
  failed,
}

/// 音视频通话状态机，全应用同一时间最多维护一条活跃通话 `_ActiveCall`。
class CallController extends ChangeNotifier {
  /// 创建通话控制器并立即订阅实时信令消息、实时连接状态与登录会话变更事件。
  CallController({
    required RealtimeService realtime,
    required TokenStore tokenStore,
    required Future<List<Map<String, Object>>> Function({
      CancelToken? cancelToken,
    })
    iceServers,
    required Future<String?> Function(int conversationId, int peerId) peerName,
    OpenCallMedia openMedia = openWebRtcMedia,
  }) : _realtime = realtime,
       _tokens = tokenStore,
       _iceServers = iceServers,
       _peerName = peerName,
       _openMedia = openMedia {
    _revision = _tokens.revision;
    _realtime.addListener(_onRealtime);
    // 实时通道断开时立即清除待处理来电并按断连结束当前通话，避免半挂死状态。
    _connection = _realtime.connection.listen((connected) {
      if (connected) return;
      _pendingInvitation = null;
      if (_call != null) _finish(CallOutcome.disconnected);
    });
    _stopSession = _tokens.listenSessionChanges(_onSessionChanged);
  }

  final RealtimeService _realtime;
  final TokenStore _tokens;
  final Future<List<Map<String, Object>>> Function({CancelToken? cancelToken})
  _iceServers;
  final Future<String?> Function(int conversationId, int peerId) _peerName;
  final OpenCallMedia _openMedia;
  // 本客户端进程唯一的设备实例 UUID，用于多端登录时区分被叫接听端与主叫端。
  final _clientId = const Uuid().v4();
  late final StreamSubscription<bool> _connection;
  late final VoidCallback _stopSession;
  late int _revision;
  bool _disposed = false;
  // 缓存从当前访问令牌解析出的用户 ID，会话变更时置空重新读取。
  Future<int?>? _actor;
  // 正在异步解析当前用户 ID 以核对身份的待接管来电邀请。
  CallSignal? _pendingInvitation;
  _ActiveCall? _call;
  CallOutcome? _outcome;
  CallMediaError? _mediaError;

  /// 当前活跃通话阶段；无进行中通话时为 null。
  CallPhase? get phase => _call?.phase;

  /// 当前活跃通话的语音/视频模式。
  CallMode? get mode => _call?.mode;

  /// 当前对端展示名称（来电时可能异步补齐）。
  String? get peerName => _call?.peerName;

  /// 最近一次通话结束的信令归因；通话进行中或清理后为 null。
  CallOutcome? get outcome => _outcome;

  /// 最近一次媒体层初始化/协商错误，优先于 `outcome` 展示给用户。
  CallMediaError? get mediaError => _mediaError;

  /// 本地摄像头预览渲染器。
  RTCVideoRenderer? get localVideo => _call?.media?.localVideo;

  /// 远端视频/音频渲染器。
  RTCVideoRenderer? get remoteVideo => _call?.media?.remoteVideo;

  // 校验控制器未释放且登录会话修订号稳定，阻止跨账号异步回调落地。
  bool _sessionIs(int revision) =>
      !_disposed && _tokens.revision == revision && !_tokens.isSessionChanging;

  // 校验给定通话仍是当前唯一活跃实例且所属登录会话未失效。
  bool _owns(_ActiveCall call) =>
      identical(_call, call) && _sessionIs(call.revision);

  // 懒读取并缓存当前访问令牌内的用户 ID，读取失败降级为 null。
  Future<int?> _readActor() => _actor ??= _tokens.read().then((token) {
    return token == null
        ? null
        : realtimeUserIdFromAccessToken(token.accessToken);
  }, onError: (Object _) => null);

  // 登录态切换或登出时作废缓存身份与挂起邀请，并强制清理任何在途通话。
  void _onSessionChanged() {
    if (_revision == _tokens.revision) return;
    _revision = _tokens.revision;
    _actor = null;
    _pendingInvitation = null;
    _finish();
  }

  /// 作为主叫向指定会话发起语音或视频通话：先本地准备 ICE 与设备媒体，再发送 `call_invite`。
  Future<void> start({
    required int conversationId,
    required CallMode mode,
    int? peerId,
    String? peerName,
    bool Function()? current,
  }) async {
    if (_call != null ||
        !validCallParticipant(conversationId) ||
        (peerId != null && !validCallParticipant(peerId))) {
      return;
    }
    final revision = _tokens.revision;
    if (!_sessionIs(revision)) return;
    final actor = await _readActor();
    if (!_sessionIs(revision) || current?.call() == false || _call != null) {
      return;
    }
    // 禁止呼叫自己或在实时通道未就绪时发起呼叫。
    if (actor == null || peerId == actor || !_realtime.isConnected) {
      _finish(CallOutcome.unavailable);
      return;
    }
    final call = _ActiveCall(
      id: const Uuid().v4(),
      conversationId: conversationId,
      revision: revision,
      mode: mode,
      actor: actor,
      callerClient: _clientId,
      incoming: false,
      peerId: peerId,
      peerName: peerName,
      phase: CallPhase.preparing,
    );
    _setCall(call);
    // 先准备媒体设备与 ICE 再发邀请，避免对方响铃接通时本端权限或设备失败。
    if (!await _prepare(call) || !_owns(call)) return;
    if (!_send(call, CallAction.invite, {'mode': mode.name})) {
      _finish(CallOutcome.unavailable);
      return;
    }
    call.invited = true;
    call.phase = CallPhase.ringing;
    _scheduleTimeout(call, callRingTimeout);
    notifyListeners();
  }

  /// 作为被叫接听当前来电：先准备本地媒体与 ICE，就绪后再发送 `call_accept`。
  Future<void> accept() async {
    final call = _call;
    if (call == null || !_owns(call) || call.phase != CallPhase.incoming) {
      return;
    }
    call.phase = CallPhase.preparing;
    notifyListeners();
    if (!await _prepare(call) || !_owns(call)) return;
    if (!_send(call, CallAction.accept)) {
      _finish(CallOutcome.unavailable);
      return;
    }
    call.acceptSent = true;
  }

  /// 主动结束当前通话（依阶段发送拒接、取消或挂断信令）并释放全部本地资源。
  void end() {
    final call = _call;
    if (call == null) return;
    _sendEnd(call);
    _finish();
  }

  /// 清除已展示的通话结束归因或媒体错误提示，关闭结果浮层。
  void clearOutcome() {
    if (_outcome == null && _mediaError == null) return;
    _outcome = null;
    _mediaError = null;
    notifyListeners();
  }

  // 激活新通话，重置历史结束提示并启动初始振铃/准备阶段超时保护。
  void _setCall(_ActiveCall call) {
    _call = call;
    _outcome = null;
    _mediaError = null;
    _scheduleTimeout(call, callRingTimeout);
    notifyListeners();
  }

  // 异步补全来电主叫方的昵称，失败时静默降级不中断通话流程。
  Future<void> _showSender(_ActiveCall call) async {
    final peer = call.peerId;
    if (peer == null) return;
    try {
      final name = await _peerName(call.conversationId, peer);
      if (_owns(call) && name != null && name.isNotEmpty) {
        call.peerName = name;
        notifyListeners();
      }
    } catch (_) {
      // The call is still addressable by its authenticated conversation ID.
    }
  }

  // 拉取 ICE 配置并打开 WebRTC 媒体会话；任一步骤失活时立即释放已创建资源，异常按类型上报。
  Future<bool> _prepare(_ActiveCall call) async {
    try {
      final iceServers = await _iceServers(cancelToken: call.cancel);
      if (!_owns(call)) return false;
      final media = await _openMedia(
        mode: call.mode,
        iceServers: iceServers,
        onCandidate: (candidate) => _localCandidate(call, candidate),
        onStatus: (status) => _mediaStatus(call, status),
        current: () => _owns(call),
      );
      // 若媒体创建完成期间通话已被取消或切换，必须立刻释放刚打开的媒体会话。
      if (!_owns(call)) {
        await media.dispose();
        return false;
      }
      call.media = media;
      return true;
    } catch (error) {
      if (_owns(call)) {
        _sendEnd(call);
        if (error is CallMediaError) {
          _close(null, error);
        } else {
          _finish(CallOutcome.unavailable);
        }
      }
      return false;
    }
  }

  // 实时消息总入口：分发服务端错误回包、新来电邀请、当前通话信令以及挂起邀请的提前终结信令。
  void _onRealtime(Map<String, dynamic> raw) {
    final call = _call;
    final data = raw['data'];
    // 命中当前通话的通用服务端 error 事件时立即终止通话并通知对端（若已接通）。
    if (raw['type'] == 'error' &&
        call != null &&
        _owns(call) &&
        data is Map<String, dynamic> &&
        data['call_id'] == call.id) {
      if (call.calleeClient != null) _sendEnd(call);
      _finish(CallOutcome.unavailable);
      return;
    }
    final signal = CallSignal.decode(raw);
    if (signal == null) return;
    // 无活跃通话或本地呼出尚在准备期（未发出 invite）时，允许接管新的来电邀请。
    if (signal.action == CallAction.invite && (call == null || !call.invited)) {
      _pendingInvitation = signal;
      unawaited(_receiveInvitation(signal));
    } else if (call != null && _owns(call) && call.matches(signal)) {
      _receiveSignal(call, signal);
    } else {
      // 若挂起等待异步鉴权的来电在落盘前就收到取消/接听/拒绝/超时，立即作废该挂起邀请。
      final pending = _pendingInvitation;
      if (pending != null &&
          signal.id == pending.id &&
          signal.conversationId == pending.conversationId &&
          signal.callerClient == pending.callerClient &&
          (signal.action == CallAction.cancel ||
              signal.action == CallAction.accept ||
              signal.action == CallAction.reject ||
              signal.action == CallAction.timeout)) {
        _pendingInvitation = null;
      }
    }
  }

  // 校验来电接收者身份并落地为 `CallPhase.incoming` 活跃通话。
  Future<void> _receiveInvitation(CallSignal signal) async {
    final revision = _tokens.revision;
    if (!_sessionIs(revision)) return;
    final actor = await _readActor();
    if (!_sessionIs(revision) || !identical(_pendingInvitation, signal)) return;
    _pendingInvitation = null;
    if (actor == null || actor != signal.calleeId) return;
    final previous = _call;
    if (previous != null) {
      // 若本端已实际发出呼出邀请则忽略并行来电，否则关闭尚未发出的本地准备态让位给来电。
      if (previous.invited) return;
      _finish();
    }
    final call = _ActiveCall(
      id: signal.id,
      conversationId: signal.conversationId,
      revision: revision,
      mode: signal.mode,
      actor: actor,
      callerClient: signal.callerClient,
      incoming: true,
      peerId: signal.callerId,
      phase: CallPhase.incoming,
    )..invited = true;
    _setCall(call);
    unawaited(_showSender(call));
  }

  // 根据入站信令动作推进当前通话状态机。
  void _receiveSignal(_ActiveCall call, CallSignal signal) {
    switch (signal.action) {
      case CallAction.invite:
        return;
      case CallAction.accept:
        // 同一账号的其他终端已抢先接听该来电时，本端以 `answeredElsewhere` 优雅退出。
        if (call.incoming && signal.calleeClient != _clientId) {
          _finish(CallOutcome.answeredElsewhere);
          return;
        }
        // 防重入且确保本地媒体已就绪、阶段合法（被叫需已发 accept，主叫需在 ringing 态）。
        if (call.calleeClient != null ||
            call.media == null ||
            (call.incoming
                ? !call.acceptSent
                : call.phase != CallPhase.ringing)) {
          return;
        }
        call.calleeClient = signal.calleeClient;
        call.phase = CallPhase.connecting;
        _scheduleTimeout(call, callRingTimeout);
        notifyListeners();
        // 绑定被叫设备后由主叫发起 SDP Offer，随后按序回放在 accept 之前提前到达的媒体信令。
        if (!call.incoming) _enqueue(call, () => _sendSdp(call, offer: true));
        for (final early in call.earlySignals) {
          if (call.matches(early)) _receiveSignal(call, early);
        }
        call.earlySignals.clear();
      case CallAction.offer:
      case CallAction.answer:
        // 方向校验：仅被叫接收 Offer、仅主叫接收 Answer。
        if ((signal.action == CallAction.offer) != call.incoming) return;
        _mediaSignal(call, signal, () => _applyRemoteSdp(call, signal));
      case CallAction.ice:
        _mediaSignal(
          call,
          signal,
          () => _remoteCandidates(call, signal.candidates),
        );
      case CallAction.reject:
        _finish(CallOutcome.rejected);
      case CallAction.cancel:
      case CallAction.hangup:
        _finish(CallOutcome.ended);
      case CallAction.timeout:
        _finish(CallOutcome.timeout);
      case CallAction.busy:
        _finish(CallOutcome.busy);
      case CallAction.unavailable:
        _finish(CallOutcome.unavailable);
    }
  }

  // 分发媒体协商信令：已绑定被叫设备则进入串行队列，否则在安全上限内暂存至 `earlySignals`。
  void _mediaSignal(
    _ActiveCall call,
    CallSignal signal,
    Future<void> Function() operation,
  ) {
    if (call.calleeClient != null) {
      _enqueue(call, operation);
    } else if (call.earlySignals.length < callIceBatchSize &&
        (call.incoming
            ? call.acceptSent && signal.calleeClient == _clientId
            : call.invited)) {
      call.earlySignals.add(signal);
    }
  }

  // 将 SDP/ICE 异步操作串行追加到 `call.signaling` 链，避免乱序调用 WebRTC 状态机引发异常。
  void _enqueue(_ActiveCall call, Future<void> Function() operation) {
    call.signaling = call.signaling
        .then((_) async {
          if (_owns(call)) await operation();
        })
        .catchError((Object _) {
          if (_owns(call)) {
            _sendEnd(call);
            _finish(CallOutcome.failed);
          }
        });
  }

  // 生成本地 Offer 或 Answer 并通过信令发出，成功后启动待发送本地 ICE 候选的批量调度。
  Future<void> _sendSdp(_ActiveCall call, {required bool offer}) async {
    final sdp = await call.media!.localDescription(offer: offer);
    if (!_owns(call)) return;
    if (!_send(call, offer ? CallAction.offer : CallAction.answer, {
      'sdp': sdp,
    })) {
      throw CallMediaError.failed;
    }
    call.localDescription = true;
    _scheduleIce(call);
  }

  // 设置远端 SDP，随后冲刷提前缓存的远端 ICE 候选；若是被叫接收 Offer 则继续回复 Answer。
  Future<void> _applyRemoteSdp(_ActiveCall call, CallSignal signal) async {
    if (call.remoteDescription || (!call.incoming && !call.localDescription)) {
      return;
    }
    await call.media!.remoteDescription(signal.sdp!, offer: call.incoming);
    if (!_owns(call)) return;
    call.remoteDescription = true;
    final waiting = List.of(call.remoteIce);
    call.remoteIce.clear();
    await _remoteCandidates(call, waiting);
    if (call.incoming && _owns(call)) await _sendSdp(call, offer: false);
  }

  // 添加远端 ICE 候选：若远端 SDP 尚未就绪则先缓冲（上限 256 条），就绪后逐条注入连接。
  Future<void> _remoteCandidates(
    _ActiveCall call,
    List<CallCandidate> candidates,
  ) async {
    if (!call.remoteDescription) {
      call.remoteIce.addAll(candidates.take(256 - call.remoteIce.length));
      return;
    }
    for (final candidate in candidates) {
      if (!_owns(call)) return;
      try {
        await call.media!.addCandidate(candidate);
      } catch (_) {
        // A rejected ICE candidate does not prevent trying the others.
      }
    }
  }

  // 收集本端产生的有效 ICE 候选（上限 256 条）并触发防抖批量发送调度。
  void _localCandidate(_ActiveCall call, CallCandidate candidate) {
    if (!_owns(call) || !candidate.valid || call.localIce.length >= 256) return;
    call.localIce.add(candidate);
    _scheduleIce(call);
  }

  // 在本地 SDP 已发出后，以 75ms 聚合窗口按 `callIceBatchSize` 分批发送 ICE 候选以减少信令帧数。
  void _scheduleIce(_ActiveCall call) {
    if (!call.localDescription ||
        call.localIce.isEmpty ||
        call.iceTimer != null) {
      return;
    }
    call.iceTimer = Timer(const Duration(milliseconds: 75), () {
      call.iceTimer = null;
      while (_owns(call) && call.localIce.isNotEmpty) {
        final batch = call.localIce
            .take(callIceBatchSize)
            .map((candidate) => candidate.toJson())
            .toList();
        call.localIce.removeRange(0, batch.length);
        if (!_send(call, CallAction.ice, {'candidates': batch})) {
          _sendEnd(call);
          _finish(CallOutcome.disconnected);
          return;
        }
      }
    });
  }

  // 处理 WebRTC 媒体层连接状态跃迁：接通后切换为最大通话时长限制，失败则挂断并结束。
  void _mediaStatus(_ActiveCall call, CallMediaStatus status) {
    if (!_owns(call) || call.calleeClient == null) return;
    switch (status) {
      case CallMediaStatus.connected:
        if (call.phase == CallPhase.connected) return;
        call.phase = CallPhase.connected;
        _scheduleTimeout(call, callMaximumDuration);
        notifyListeners();
      case CallMediaStatus.failed:
        _sendEnd(call);
        _finish(CallOutcome.failed);
    }
  }

  // 仅当本控制器仍持有该通话时，通过实时服务发送携带通用头字段的通话信令帧。
  bool _send(
    _ActiveCall call,
    CallAction action, [
    Map<String, Object> fields = const {},
  ]) =>
      _owns(call) &&
      _realtime.send({
        'type': action.wire,
        'data': {
          'call_id': call.id,
          'conversation_id': call.conversationId,
          'client_id': _clientId,
          ...fields,
        },
      });

  // 按当前通话进度向对端发送语义匹配的终止信令：已接听发 hangup，未接听则按角色发 reject/cancel。
  void _sendEnd(_ActiveCall call) {
    if (!call.invited) return;
    if (call.calleeClient != null || call.acceptSent) {
      _send(call, CallAction.hangup);
    } else {
      _send(call, call.incoming ? CallAction.reject : CallAction.cancel);
    }
  }

  // 重置当前通话的阶段超时定时器，到期自动通知对端并按超时收敛。
  void _scheduleTimeout(_ActiveCall call, Duration length) {
    call.timeout?.cancel();
    call.timeout = Timer(length, () {
      if (!_owns(call)) return;
      _sendEnd(call);
      _finish(CallOutcome.timeout);
    });
  }

  void _finish([CallOutcome? outcome]) => _close(outcome, null);

  // 统一关闭入口：清空活跃通话引用、记录终态、取消定时器与在途请求并异步销毁媒体会话。
  void _close(CallOutcome? outcome, CallMediaError? mediaError) {
    final call = _call;
    _call = null;
    _outcome = outcome;
    _mediaError = mediaError;
    if (call != null) {
      call.timeout?.cancel();
      call.iceTimer?.cancel();
      call.cancel.cancel();
      call.localIce.clear();
      call.remoteIce.clear();
      call.earlySignals.clear();
      final media = call.media;
      if (media != null) unawaited(media.dispose());
    }
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    // 控制器销毁前尽力通知对端挂断，再注销全部监听器并释放媒体资源。
    final call = _call;
    if (call != null) _sendEnd(call);
    _disposed = true;
    _pendingInvitation = null;
    _stopSession();
    _realtime.removeListener(_onRealtime);
    unawaited(_connection.cancel());
    _finish();
    super.dispose();
  }
}

/// 单次活跃通话的内部可变状态容器，封装标识元数据、缓冲队列、定时器和串行信令链。
class _ActiveCall {
  _ActiveCall({
    required this.id,
    required this.conversationId,
    required this.revision,
    required this.mode,
    required this.actor,
    required this.callerClient,
    required this.incoming,
    required this.phase,
    this.peerId,
    this.peerName,
  });

  final String id, callerClient;
  final int conversationId, revision, actor;
  final int? peerId;
  final CallMode mode;
  final bool incoming;
  final cancel = CancelToken();
  String? calleeClient, peerName;
  CallPhase phase;
  CallMediaSession? media;
  bool invited = false, acceptSent = false;
  bool localDescription = false, remoteDescription = false;
  final localIce = <CallCandidate>[], remoteIce = <CallCandidate>[];
  final earlySignals = <CallSignal>[];
  Timer? timeout, iceTimer;
  Future<void> signaling = Future.value();

  /// 校验入站信令是否严格匹配当前通话的 ID、会话、模式、主被叫用户与已锁定的客户端实例。
  bool matches(CallSignal signal) =>
      signal.id == id &&
      signal.conversationId == conversationId &&
      signal.mode == mode &&
      signal.callerClient == callerClient &&
      (incoming
          ? signal.calleeId == actor && signal.callerId == peerId
          : signal.callerId == actor &&
                (peerId == null || signal.calleeId == peerId)) &&
      (calleeClient == null || signal.calleeClient == calleeClient);
}
