// 通用可中断弹簧按压交互包装器：统一处理触摸/鼠标按压缩放、桌面悬停遮罩、键盘焦点环与移动端触觉反馈。
// 上游供卡片、自定义按钮和导航条目使用，在无障碍减少动态模式下自动降级为静态高亮反馈。

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';

import '../theme/tokens.dart';

/// 点击激活时触发的系统触觉反馈类型（仅在原生 iOS / Android 生效）。
enum HapticKind { none, light, selection, medium }

/// 为自定义内容提供可中断弹簧按压缩放、桌面悬停与键盘焦点支持的交互组件。
///
/// 当 `onTap` 与 `onLongPress` 同时为 `null` 时，直接透传 `child` 而不挂载手势或动画节点。
/// Interruptible spring feedback for custom button content.
class Pressable extends StatefulWidget {
  const Pressable({
    super.key,
    required this.child,
    this.onTap,
    this.onLongPress,
    this.scale = 0.985,
    this.hoverColor,
    this.borderRadius,
    this.haptic = HapticKind.light,
  });

  final Widget child;
  final VoidCallback? onTap;
  final VoidCallback? onLongPress;
  final double scale;
  final Color? hoverColor;
  final BorderRadius? borderRadius;
  final HapticKind haptic;

  @override
  State<Pressable> createState() => _PressableState();
}

class _PressableState extends State<Pressable>
    with SingleTickerProviderStateMixin {
  // 无界动画控制器用于承载弹簧模拟，确保快速连按或中途取消时速度连续不跳帧。
  late final AnimationController _controller;
  bool _hovered = false;
  bool _focusVisible = false;
  bool _pressed = false;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController.unbounded(vsync: this, value: 1.0);
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  // 更新按压状态并驱动弹簧缩放；减少动态模式下锁定缩放为 1.0，改由前景高亮提供按压反馈。
  void _setPressed(bool pressed) {
    if (!mounted) return;
    setState(() => _pressed = pressed);
    if (AppMotion.reduced(context)) {
      _controller.value = 1.0;
      return;
    }
    // 继承当前瞬时速度，实现按压与松手无缝衔接的可中断弹簧物理效果。
    final velocity = _controller.velocity;
    _controller.animateWith(
      SpringSimulation(
        AppMotion.liquidSnapSpring,
        _controller.value,
        pressed ? widget.scale : 1.0,
        velocity,
      ),
    );
  }

  // 根据目标平台与配置的触觉等级触发系统震动，Web 与桌面平台静默跳过。
  void _triggerHaptic() {
    if (kIsWeb || widget.haptic == HapticKind.none) return;
    switch (defaultTargetPlatform) {
      case TargetPlatform.iOS:
      case TargetPlatform.android:
        switch (widget.haptic) {
          case HapticKind.light:
            HapticFeedback.lightImpact();
          case HapticKind.selection:
            HapticFeedback.selectionClick();
          case HapticKind.medium:
            HapticFeedback.mediumImpact();
          case HapticKind.none:
            break;
        }
      case TargetPlatform.fuchsia:
      case TargetPlatform.linux:
      case TargetPlatform.macOS:
      case TargetPlatform.windows:
        break;
    }
  }

  // 统一激活入口：鼠标点击、触摸轻点与键盘回车/空格均经此触发触觉并回调 `onTap`。
  void _activate() {
    _triggerHaptic();
    widget.onTap?.call();
  }

  @override
  Widget build(BuildContext context) {
    final tap = widget.onTap == null ? null : _activate;
    // 无任何交互处理器时直接返回原始子组件，避免产生多余的手势竞争与合成层。
    if (tap == null && widget.onLongPress == null) return widget.child;
    final theme = Theme.of(context);
    return FocusableActionDetector(
      enabled: tap != null,
      mouseCursor: SystemMouseCursors.click,
      onShowHoverHighlight: widget.hoverColor == null ? null : (value) => setState(() => _hovered = value),
      onShowFocusHighlight: (visible) =>
          setState(() => _focusVisible = visible),
      actions: <Type, Action<Intent>>{
        ActivateIntent: CallbackAction<ActivateIntent>(
          onInvoke: (_) {
            tap?.call();
            return null;
          },
        ),
      },
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onTapDown: (_) => _setPressed(true),
        onTapUp: (_) => _setPressed(false),
        onTapCancel: () => _setPressed(false),
        onTap: tap,
        onLongPress: widget.onLongPress,
        child: AnimatedBuilder(
          animation: _controller,
          builder: (context, child) =>
              Transform.scale(scale: _controller.value, child: child),
          // 前景装饰层按优先级叠加：减少动态按压态 > 悬停色，并独立绘制键盘焦点描边。
          child: DecoratedBox(
            position: DecorationPosition.foreground,
            decoration: BoxDecoration(
              color: _pressed && AppMotion.reduced(context)
                  ? theme.highlightColor
                  : _hovered ? widget.hoverColor : null,
              border: _focusVisible
                  ? Border.all(color: theme.colorScheme.primary, width: 2)
                  : null,
              borderRadius: widget.borderRadius ?? BorderRadius.circular(AppRadius.inner),
            ),
            child: widget.child,
          ),
        ),
      ),
    );
  }
}
