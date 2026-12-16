// 等宽数字滚动计数器组件，用于点赞数、评论数与通知未读角标的平滑数值变化。
// 依赖 `AppMotion` 统一动效曲线与无障碍减少动态策略，避免数字切换时产生布局抖动。

import 'package:flutter/material.dart';

import '../theme/tokens.dart';

/// 带方向感知纵向滑动过渡的滚动数字组件，内置等宽数字（tabular figures）排版。
///
/// 当 `hideZero` 为 `true` 且 `count <= 0` 时折叠为 `SizedBox.shrink`；
/// 可通过 `format` 自定义显示文本（如超过 99 时截断为 `99+`）。
/// Rolling numeric counter with tabular figures and critically damped slide.
class AnimatedCount extends StatefulWidget {
  const AnimatedCount({
    super.key,
    required this.count,
    this.style,
    this.hideZero = false,
    this.format,
  });

  final int count;
  final String Function(int)? format;
  final TextStyle? style;
  final bool hideZero;

  @override
  State<AnimatedCount> createState() => _AnimatedCountState();
}

class _AnimatedCountState extends State<AnimatedCount> {
  // 记录上一次显示的计数值，用于在 `build` 中判断增减方向并决定上下滚入/滚出方向。
  late int _previous;

  @override
  void initState() {
    super.initState();
    _previous = widget.count;
  }

  @override
  void didUpdateWidget(covariant AnimatedCount oldWidget) {
    super.didUpdateWidget(oldWidget);
    _previous = oldWidget.count;
  }

  @override
  Widget build(BuildContext context) {
    if (widget.hideZero && widget.count <= 0) {
      return const SizedBox.shrink();
    }
    final reduced = AppMotion.reduced(context);
    // 强制启用等宽数字字形特性，保证 0-9 切换时不引起同行元素横向跳动。
    final effectiveStyle = (widget.style ?? const TextStyle()).copyWith(
      fontFeatures: const [FontFeature.tabularFigures()],
    );
    final increasing = widget.count >= _previous;

    return AnimatedSwitcher(
      duration: reduced ? Duration.zero : const Duration(milliseconds: 180),
      switchInCurve: AppMotion.glideCurve,
      switchOutCurve: AppMotion.standardCurve,
      transitionBuilder: (child, animation) {
        // 减少动态模式下跳过位移动画，仅保留零时长切换。
        if (reduced) return FadeTransition(opacity: animation, child: child);
        // 通过当前计数键区分新进入节点与退场节点：递增时新值自下方滑入、旧值向上滑出，递减相反。
        final isIncoming = child.key == ValueKey<int>(widget.count);
        final offset = isIncoming
            ? Offset(0, increasing ? 0.28 : -0.28)
            : Offset(0, increasing ? -0.28 : 0.28);
        return FadeTransition(
          opacity: animation,
          child: SlideTransition(
            position: Tween<Offset>(
              begin: offset,
              end: Offset.zero,
            ).animate(animation),
            child: child,
          ),
        );
      },
      child: Text(
        widget.format?.call(widget.count) ?? '${widget.count}',
        key: ValueKey<int>(widget.count),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: effectiveStyle,
      ),
    );
  }
}
