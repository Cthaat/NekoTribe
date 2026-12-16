// 音视频通话实时信令协议模型与入站白名单校验。
// 定义通话模式、WebSocket 动作线协议枚举、振铃/最长通话/ICE 批量常量，以及
// `CallCandidate` 和 `CallSignal` 的严格解包校验，防止畸形 UUID、越界 SDP 或超长候选数组进入状态机。

import 'dart:convert';

/// 通话媒体模式：纯语音或音视频。
enum CallMode { voice, video }

/// 通话 WebSocket 信令动作及其在线协议中的 `type` 字段值。
enum CallAction {
  invite('call_invite'),
  accept('call_accept'),
  reject('call_reject'),
  cancel('call_cancel'),
  offer('call_sdp_offer'),
  answer('call_sdp_answer'),
  ice('call_ice'),
  hangup('call_hangup'),
  timeout('call_timeout'),
  busy('call_busy'),
  unavailable('call_unavailable');

  const CallAction(this.wire);

  /// 对应实时通道 JSON 事件中的 `type` 字符串。
  final String wire;
}

/// 呼出振铃、来电等待及接听后建连阶段的超时时长。
const callRingTimeout = Duration(seconds: 30);

/// 单次通话接通后的最长持续时长上限。
const callMaximumDuration = Duration(hours: 4);

/// 单条 `call_ice` 信令允许携带的 ICE 候选数量上限（同时用于早期信令缓冲上限）。
const callIceBatchSize = 16;

// 小写标准 36 位 UUID 正则，用于校验 call_id 与客户端实例 client_id。
final _uuid = RegExp(r'^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$');

/// 校验会话或用户 ID 是否为合法正安全整数（兼容 JS/JSON 53 位精度上限 `2^53 - 1`）。
bool validCallParticipant(Object? id) =>
    id is int && id > 0 && id <= 9007199254740991;

// 校验 call_id / client_id 是否符合小写 UUID 格式。
bool _deviceId(Object? value) => value is String && _uuid.hasMatch(value);

// 校验非空字符串的 UTF-8 编码字节数不超过上限。
bool _boundedString(Object? value, int bytes) =>
    value is String && value.isNotEmpty && utf8.encode(value).length <= bytes;

/// 单条 WebRTC ICE 候选地址载荷，支持边界校验与 JSON 编解码。
class CallCandidate {
  const CallCandidate(this.candidate, this.mid, this.line);

  /// SDP candidate 属性文本。
  final String candidate;

  /// 可选的媒体流标识 `sdpMid`。
  final String? mid;

  /// 可选的 m-line 索引 `sdpMLineIndex`（0..65535）。
  final int? line;

  /// 检查候选文本（<=2 KiB）、`mid` 长度（<=128）及 `line` 范围是否符合协议安全上限。
  bool get valid =>
      _boundedString(candidate, 2048) &&
      (mid == null || mid!.length <= 128) &&
      (line == null || (line! >= 0 && line! <= 65535));

  /// 序列化为实时信令通道约定的蛇形字段 Map。
  Map<String, Object> toJson() => {
    'candidate': candidate,
    if (mid != null) 'sdp_mid': mid!,
    if (line != null) 'sdp_mline_index': line!,
  };

  /// 从入站 JSON 对象解包并校验候选地址，不合法时返回 null。
  static CallCandidate? decode(Object? raw) {
    if (raw is! Map<String, dynamic>) return null;
    final value = raw['candidate'];
    final mid = raw['sdp_mid'];
    final line = raw['sdp_mline_index'];
    if (value is! String ||
        (mid != null && mid is! String) ||
        (line != null && line is! int)) {
      return null;
    }
    final candidate = CallCandidate(value, mid as String?, line as int?);
    return candidate.valid ? candidate : null;
  }
}

/// 校验 SDP 文本为非空且 UTF-8 长度不超过 32 KiB。
bool validCallSdp(Object? sdp) => _boundedString(sdp, 32768);

/// 经过完整结构与协议不变量校验的入站通话信令事件。
class CallSignal {
  const CallSignal({
    required this.action,
    required this.id,
    required this.conversationId,
    required this.callerId,
    required this.calleeId,
    required this.callerClient,
    required this.calleeClient,
    required this.mode,
    this.sdp,
    this.candidates = const [],
  });

  final CallAction action;
  final String id, callerClient;
  final String? calleeClient, sdp;
  final int conversationId, callerId, calleeId;
  final CallMode mode;
  final List<CallCandidate> candidates;

  /// 解析原始实时消息为 `CallSignal`；任意标识、参与方关系或载荷不符合协议规范时返回 null。
  static CallSignal? decode(Map<String, dynamic> event) {
    final action = CallAction.values
        .where((item) => item.wire == event['type'])
        .firstOrNull;
    final data = event['data'];
    if (action == null || data is! Map<String, dynamic>) return null;
    final id = data['call_id'];
    final conversation = data['conversation_id'];
    final caller = data['caller_id'];
    final callee = data['callee_id'];
    final callerClient = data['caller_client_id'];
    final calleeClient = data['callee_client_id'];
    final mode = switch (data['mode']) {
      'voice' => CallMode.voice,
      'video' => CallMode.video,
      _ => null,
    };
    // 校验基础元数据不变量：合法 UUID、合法正整数 ID、主被叫不可为同一账号且模式已知。
    if (!_deviceId(id) ||
        !validCallParticipant(conversation) ||
        !validCallParticipant(caller) ||
        !validCallParticipant(callee) ||
        caller == callee ||
        !_deviceId(callerClient) ||
        (calleeClient != null && !_deviceId(calleeClient)) ||
        mode == null) {
      return null;
    }
    // 接听及后续媒体协商/挂断信令必须已锁定具体的被叫设备实例 ID。
    final requiresCallee = switch (action) {
      CallAction.accept ||
      CallAction.offer ||
      CallAction.answer ||
      CallAction.ice ||
      CallAction.hangup => true,
      _ => false,
    };
    if (requiresCallee && calleeClient == null) return null;
    String? sdp;
    var candidates = <CallCandidate>[];
    if (action == CallAction.offer || action == CallAction.answer) {
      final raw = data['sdp'];
      if (!validCallSdp(raw)) return null;
      sdp = raw as String;
    } else if (action == CallAction.ice) {
      final raw = data['candidates'];
      if (raw is! List || raw.isEmpty || raw.length > callIceBatchSize) {
        return null;
      }
      // 整批候选采取全有或全无策略：任一条不合法即丢弃整条 ICE 信令。
      for (final value in raw) {
        final candidate = CallCandidate.decode(value);
        if (candidate == null) return null;
        candidates.add(candidate);
      }
    }
    return CallSignal(
      action: action,
      id: id as String,
      conversationId: conversation as int,
      callerId: caller as int,
      calleeId: callee as int,
      callerClient: callerClient as String,
      calleeClient: calleeClient as String?,
      mode: mode,
      sdp: sdp,
      candidates: candidates,
    );
  }
}
