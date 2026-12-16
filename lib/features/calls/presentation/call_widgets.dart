// 音视频通话入口菜单与全局顶部悬浮通话面板组件。
// `CallMenu` 提供发起语音/视频通话的弹出菜单；`CallOverlay` 包裹应用根视图，监听 `callControllerProvider`
// 在活跃通话或存在结束/错误反馈时渲染液态玻璃浮层，并在应用退出请求时主动挂断释放通话资源。

import 'dart:async';
import 'dart:ui' show AppExitResponse;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../data/call_media.dart';
import '../data/call_signaling.dart';
import 'call_controller.dart';

/// 聊天页顶部使用的通话模式选择菜单（语音通话 / 视频通话）。
class CallMenu extends StatelessWidget {
  const CallMenu({super.key, required this.onSelected});

  /// 用户选定具体通话模式后的回调。
  final ValueChanged<CallMode> onSelected;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return PopupMenuButton<CallMode>(
      tooltip: l10n.t('call.start'),
      icon: const Icon(Icons.call_outlined),
      onSelected: onSelected,
      itemBuilder: (_) => [
        PopupMenuItem(value: CallMode.voice, child: Text(l10n.t('call.voice'))),
        PopupMenuItem(value: CallMode.video, child: Text(l10n.t('call.video'))),
      ],
    );
  }
}

/// 全局通话浮层容器，挂载于应用内容之上并监听应用退出生命周期以清理活跃通话。
class CallOverlay extends ConsumerStatefulWidget {
  const CallOverlay({super.key, required this.child});

  /// 被包裹的主应用页面子树。
  final Widget child;

  @override
  ConsumerState<CallOverlay> createState() => _CallOverlayState();
}

class _CallOverlayState extends ConsumerState<CallOverlay> {
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    // 桌面/系统触发退出应用前主动发送挂断并释放媒体设备，避免对端长时间等待超时。
    _lifecycle = AppLifecycleListener(
      onExitRequested: () async {
        ref.read(callControllerProvider).end();
        return AppExitResponse.exit;
      },
    );
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final call = ref.watch(callControllerProvider);
    return Stack(
      fit: StackFit.expand,
      children: [
        widget.child,
        // 仅当存在进行中通话、通话结束归因或媒体层错误时叠加顶部液态玻璃通话面板。
        if (call.phase != null ||
            call.outcome != null ||
            call.mediaError != null)
          Positioned.fill(
            child: SafeArea(
              child: Align(
                alignment: Alignment.topCenter,
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 400),
                    child: LiquidGlassSurface(preset: LiquidGlassPreset.popover,
                      borderRadius: BorderRadius.circular(24), child: _CallPanel(call: call)),
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// 通话浮层内部面板：按 `CallController` 状态展示标题、画中画视频流与阶段对应操作按钮。
class _CallPanel extends StatelessWidget {
  const _CallPanel({required this.call});

  final CallController call;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final phase = call.phase;
    final remote = call.remoteVideo;
    final local = call.localVideo;
    // 将当前通话阶段（或结束后的错误/归因）映射为对应多语言状态文案键。
    final status = switch (phase) {
      CallPhase.incoming =>
        call.mode == CallMode.video
            ? 'call.incoming_video'
            : 'call.incoming_voice',
      CallPhase.preparing => 'call.preparing',
      CallPhase.ringing => 'call.ringing',
      CallPhase.connecting => 'call.connecting',
      CallPhase.connected =>
        call.mode == CallMode.video ? 'call.video' : 'call.voice',
      null => _outcomeText(),
    };
    return Material(
      type: MaterialType.transparency,
      borderRadius: BorderRadius.circular(16),
      clipBehavior: Clip.antiAlias,
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Semantics(
              liveRegion: true,
              child: Text(
                l10n.t(status),
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            if (call.peerName case final name?) Text(name),
            // 视频通话且本远端渲染器均已初始化时，以远端为主画面、本地镜像小窗叠加于右下角。
            if (call.mode == CallMode.video && remote != null && local != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: SizedBox(
                  height: (MediaQuery.sizeOf(context).height * 0.35)
                      .clamp(100, 230)
                      .toDouble(),
                  child: ColoredBox(
                    color: Colors.black,
                    child: Stack(
                      fit: StackFit.expand,
                      children: [
                        RTCVideoView(remote),
                        Positioned(
                          right: 4,
                          bottom: 4,
                          width: 96,
                          height: 72,
                          child: RTCVideoView(local, mirror: true),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            const SizedBox(height: 8),
            // 按通话阶段动态切换操作区：来电展示接听/拒绝，呼出中为取消，已接通为挂断，结束后为关闭。
            Wrap(
              alignment: WrapAlignment.end,
              spacing: 8,
              children: [
                if (phase == CallPhase.incoming)
                  FilledButton.icon(
                    onPressed: () => unawaited(call.accept()),
                    icon: const Icon(Icons.call),
                    label: Text(l10n.t('call.accept')),
                  ),
                if (phase != null)
                  OutlinedButton.icon(
                    onPressed: call.end,
                    icon: const Icon(Icons.call_end),
                    label: Text(
                      l10n.t(switch (phase) {
                        CallPhase.incoming => 'call.reject',
                        CallPhase.preparing ||
                        CallPhase.ringing => 'common.cancel',
                        _ => 'call.hangup',
                      }),
                    ),
                  )
                else
                  TextButton(
                    onPressed: call.clearOutcome,
                    child: Text(l10n.t('common.close')),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// 优先根据媒体层错误映射提示键，其次按信令结束归因返回对应文案键。
  String _outcomeText() => switch (call.mediaError) {
    CallMediaError.unsupported => 'call.unsupported',
    CallMediaError.insecure => 'call.insecure',
    CallMediaError.permissionDenied => 'call.permission',
    CallMediaError.deviceUnavailable => 'call.device_unavailable',
    CallMediaError.failed => 'call.failed',
    null => switch (call.outcome) {
      CallOutcome.rejected => 'call.rejected',
      CallOutcome.timeout => 'call.timeout',
      CallOutcome.busy => 'call.busy',
      CallOutcome.unavailable => 'call.unavailable',
      CallOutcome.disconnected => 'call.disconnected',
      CallOutcome.ended => 'call.ended',
      CallOutcome.answeredElsewhere => 'call.answered_elsewhere',
      CallOutcome.failed || null => 'call.failed',
    },
  };
}
