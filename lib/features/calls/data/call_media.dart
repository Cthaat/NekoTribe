// WebRTC 音视频通话媒体会话抽象与实现。
// 负责在通话准备阶段检测平台与安全上下文、申请麦克风/摄像头权限、初始化本地与远端渲染器、
// 建立 Unified Plan `RTCPeerConnection` 并桥接 ICE 候选、连接状态与远端媒体流；
// 全流程在关键异步检查点通过 `current()` 校验通话有效性，任何异常或取消均确保彻底释放采集设备。

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'call_environment.dart'
    if (dart.library.js_interop) 'call_environment_web.dart';
import 'call_signaling.dart';

/// 媒体会话初始化或 SDP 协商过程中的分类错误，用于上层映射用户可见提示文案。
enum CallMediaError implements Exception {
  unsupported,
  insecure,
  permissionDenied,
  deviceUnavailable,
  failed,
}

/// 底层 WebRTC 连接向控制器上报的简化媒体连接状态。
enum CallMediaStatus { connected, failed }

/// 音视频媒体会话抽象接口，便于 `CallController` 解耦具体 WebRTC 实现及编写测试替身。
abstract interface class CallMediaSession {
  /// 本地预览视频渲染器；仅视频通话时创建。
  RTCVideoRenderer? get localVideo;

  /// 远端音视频渲染器；视频通话或 Web 端音频播放时创建。
  RTCVideoRenderer? get remoteVideo;

  /// 生成并设置本地 SDP（`offer` 为 true 创建 Offer，否则创建 Answer），返回校验后的 SDP 文本。
  Future<String> localDescription({required bool offer});

  /// 应用对端传来的 SDP 描述。
  Future<void> remoteDescription(String sdp, {required bool offer});

  /// 向连接追加一条对端 ICE 候选地址。
  Future<void> addCandidate(CallCandidate candidate);

  /// 停止所有本地/远端媒体轨并释放 PeerConnection 与视频渲染器。
  Future<void> dispose();
}

/// 打开媒体会话的工厂函数签名，供 `CallController` 注入默认 WebRTC 实现或 mock。
typedef OpenCallMedia =
    Future<CallMediaSession> Function({
      required CallMode mode,
      required List<Map<String, Object>> iceServers,
      required ValueChanged<CallCandidate> onCandidate,
      required ValueChanged<CallMediaStatus> onStatus,
      required bool Function() current,
    });

/// 默认 WebRTC 媒体会话创建函数：依次完成环境检测、设备采集、渲染器初始化与 PeerConnection 装配。
Future<CallMediaSession> openWebRtcMedia({
  required CallMode mode,
  required List<Map<String, Object>> iceServers,
  required ValueChanged<CallCandidate> onCandidate,
  required ValueChanged<CallMediaStatus> onStatus,
  required bool Function() current,
}) async {
  // 前置环境校验：非安全上下文或缺少 WebRTC 能力/处于不支持的 Fuchsia 平台时立即拒绝。
  if (!callSecureContext) throw CallMediaError.insecure;
  if (!callBrowserSupported ||
      (!kIsWeb && defaultTargetPlatform == TargetPlatform.fuchsia)) {
    throw CallMediaError.unsupported;
  }
  final video = mode == CallMode.video;
  final session = _WebRtcMediaSession();
  try {
    session._local = await navigator.mediaDevices.getUserMedia({
      'audio': true,
      'video': video,
    });
  } catch (error) {
    // 按插件缺失、权限拒绝对关键词及设备不可用三类归因，向用户提供可操作提示。
    if (error is MissingPluginException) throw CallMediaError.unsupported;
    final message = error.toString().toLowerCase();
    if (message.contains('denied') ||
        message.contains('notallowed') ||
        message.contains('permission') ||
        message.contains('securityerror')) {
      throw CallMediaError.permissionDenied;
    }
    throw CallMediaError.deviceUnavailable;
  }
  try {
    // 异步权限弹窗返回后再次确认所属通话仍然有效，防止在等待期间已挂断。
    if (!current()) throw CallMediaError.failed;
    final local = session._local!;
    if (local.getAudioTracks().isEmpty ||
        (video && local.getVideoTracks().isEmpty)) {
      throw CallMediaError.deviceUnavailable;
    }
    if (video) {
      final renderer = session.localVideo = RTCVideoRenderer();
      await renderer.initialize();
      // Web 端本地预览元素需静音，防止采集音频经本地标签回放产生啸叫。
      if (kIsWeb) renderer.muted = true;
      renderer.srcObject = local;
    }
    // Web 端即便纯语音通话也需要远端渲染器挂载流以驱动浏览器音频输出。
    if (video || kIsWeb) {
      final renderer = session.remoteVideo = RTCVideoRenderer();
      await renderer.initialize();
    }
    if (!current()) throw CallMediaError.failed;
    final peer = session._connection = await createPeerConnection({
      'iceServers': iceServers,
      'sdpSemantics': 'unified-plan',
    });
    if (!current()) throw CallMediaError.failed;
    // 绑定 ICE、连接状态与远端媒体流回调，回调内均校验 current() 避免已关闭会话触发状态跃迁。
    peer.onIceCandidate = (candidate) {
      if (!current() || candidate.candidate == null) return;
      onCandidate(
        CallCandidate(
          candidate.candidate!,
          candidate.sdpMid,
          candidate.sdpMLineIndex,
        ),
      );
    };
    peer.onConnectionState = (state) {
      if (!current()) return;
      if (state == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
        onStatus(CallMediaStatus.connected);
      } else if (state == RTCPeerConnectionState.RTCPeerConnectionStateFailed ||
          state == RTCPeerConnectionState.RTCPeerConnectionStateClosed) {
        onStatus(CallMediaStatus.failed);
      }
    };
    peer.onTrack = (event) {
      if (!current()) return;
      final stream = event.streams.firstOrNull;
      if (stream != null) {
        session._remote = stream;
        session.remoteVideo?.srcObject = stream;
      }
    };
    for (final track in local.getTracks()) {
      if (!current()) throw CallMediaError.failed;
      await peer.addTrack(track, local);
    }
    return session;
  } catch (error) {
    // 初始化中途任何失败或通话被取消时，必须同步回收已打开的流、渲染器与连接，避免设备占用泄漏。
    await session.dispose();
    if (error is CallMediaError) rethrow;
    if (error is MissingPluginException) throw CallMediaError.unsupported;
    throw CallMediaError.failed;
  }
}

/// 基于 `flutter_webrtc` 的 `CallMediaSession` 具体实现。
class _WebRtcMediaSession implements CallMediaSession {
  RTCPeerConnection? _connection;
  MediaStream? _local, _remote;
  @override
  RTCVideoRenderer? localVideo;
  @override
  RTCVideoRenderer? remoteVideo;

  @override
  Future<String> localDescription({required bool offer}) async {
    final peer = _connection!;
    final description = offer
        ? await peer.createOffer()
        : await peer.createAnswer();
    await peer.setLocalDescription(description);
    final sdp = description.sdp;
    // 出口二次校验生成的 SDP 字节上限，防止超出信令协议约束。
    if (!validCallSdp(sdp)) throw CallMediaError.failed;
    return sdp!;
  }

  @override
  Future<void> remoteDescription(String sdp, {required bool offer}) =>
      _connection!.setRemoteDescription(
        RTCSessionDescription(sdp, offer ? 'offer' : 'answer'),
      );

  @override
  Future<void> addCandidate(CallCandidate candidate) =>
      _connection!.addCandidate(
        RTCIceCandidate(candidate.candidate, candidate.mid, candidate.line),
      );

  @override
  Future<void> dispose() async {
    // 先快照并置空全部成员引用、解绑 PeerConnection 回调，保证清理过程幂等且不再外发回调。
    final local = _local;
    final remote = _remote;
    final peer = _connection;
    final localRenderer = localVideo;
    final remoteRenderer = remoteVideo;
    _local = _remote = null;
    _connection = null;
    localVideo = remoteVideo = null;
    if (peer != null) {
      peer.onIceCandidate = null;
      peer.onTrack = null;
      peer.onConnectionState = null;
    }
    await Future.wait([
      for (final stream in [local, remote])
        if (stream != null) _disposeStream(stream),
      if (peer != null) _ignoreCleanup(peer.dispose),
      for (final renderer in [localRenderer, remoteRenderer])
        if (renderer != null) _ignoreCleanup(renderer.dispose),
    ]);
  }

  /// 停止媒体流内全部音视频轨后再释放流对象本身。
  Future<void> _disposeStream(MediaStream stream) async {
    await Future.wait(
      stream.getTracks().map((track) => _ignoreCleanup(track.stop)),
    );
    await _ignoreCleanup(stream.dispose);
  }

  /// 隔离单个清理步骤的异常，确保其余轨道与连接仍能正常释放。
  Future<void> _ignoreCleanup(Future<void> Function() dispose) async {
    try {
      await dispose();
    } catch (_) {
      // Cleanup of other tracks and the peer connection must still proceed.
    }
  }
}
