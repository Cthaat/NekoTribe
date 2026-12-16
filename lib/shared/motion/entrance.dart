// 入场与确认态微交互动效原语集合，包含列表首屏错峰入场 `StaggeredEntrance`、
// 状态变更弹簧缩放 `SpringPop` 及物理弹簧曲线适配器 `LiquidSnapCurve`。
// 所有动效均读取 `AppMotion` 令牌并在无障碍减少动态开启时自动降级为零开销直出。

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';

import '../theme/tokens.dart';

/// 信息流首屏条目的错峰淡入与轻微上移入场容器。
///
/// 仅对 `[0, AppMotion.staggerMaxItems)` 范围内的索引执行一次入场动画；
/// 超出上限、处于减少动态模式或同一滚动列表中已展示过的索引会直接渲染 `child`，不创建动画控制器。
/// Staggered fade + subtle upward slide for the first screen of feed items.
/// Items beyond [AppMotion.staggerMaxItems] render immediately with zero cost.
class StaggeredEntrance extends StatefulWidget {
  const StaggeredEntrance({
    super.key,
    required this.index,
    required this.child,
  });

  final int index;
  final Widget child;

  @override
  State<StaggeredEntrance> createState() => _StaggeredEntranceState();
}

class _StaggeredEntranceState extends State<StaggeredEntrance>
    with SingleTickerProviderStateMixin {
  AnimationController? _controller;
  // 按所属滚动容器弱引用缓存已播放过入场动画的索引集合，防止列表回收重滑回来时重复播放。
  static final _seenByList = Expando<Set<int>>();
  bool _started = false;
  late Interval _interval;

  bool get _eligible => widget.index >= 0 && widget.index < AppMotion.staggerMaxItems;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 若开启减少动态或索引不在首屏错峰范围内，直接跳过动画并将已存在控制器置为终态。
    if (AppMotion.reduced(context) || !_eligible) {
      _started = true;
      _controller?.value = 1;
      return;
    }
    if (_started) return;
    _started = true;
    // 在同一个 `Scrollable` 生命周期内每个索引只入场一次，避免滚出视口再滚回时闪烁。
    final list = Scrollable.maybeOf(context);
    if (list != null && !(_seenByList[list] ??= <int>{}).add(widget.index)) return;
    // 将延迟等待时间与基础时长合并到单个控制器中，通过 `Interval` 实现无额外 `Timer` 的错峰调度。
    final wait = AppMotion.staggerStep * widget.index;
    final duration = AppMotion.base + wait;
    _interval = Interval(wait.inMicroseconds / duration.inMicroseconds, 1, curve: AppMotion.emphasizedDecelerate);
    _controller = AnimationController(vsync: this, duration: duration)..forward();
  }

  @override
  void dispose() {
    _controller?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    // 未创建控制器时直接透传子节点，避免额外构建过渡包装层。
    if (controller == null) return widget.child;
    final curved = controller.drive(CurveTween(curve: _interval));
    return FadeTransition(
      opacity: curved,
      child: SlideTransition(
        position: Tween<Offset>(
          begin: const Offset(0, 0.04),
          end: Offset.zero,
        ).animate(curved),
        child: widget.child,
      ),
    );
  }
}

/// 当受控 `value` 变化时，用弹簧物理效果将子组件从 `from` 缩放回 `1.0` 以给出确认反馈，
/// 同时不更换子树 key，从而保留子组件内部状态。
/// A confirmed change briefly compresses its icon, preserving child state.
class SpringPop extends StatefulWidget {
  const SpringPop({super.key, required this.value, required this.child, this.from = .86});
  final Object value;
  final Widget child;
  final double from;
  @override
  State<SpringPop> createState() => _SpringPopState();
}

class _SpringPopState extends State<SpringPop> with SingleTickerProviderStateMixin {
  // 使用无界控制器以支持弹簧模拟越过 1.0 时的轻微过冲回弹。
  late final _scale = AnimationController.unbounded(vsync: this, value: 1);
  @override
  void didUpdateWidget(SpringPop oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.value != oldWidget.value && !AppMotion.reduced(context)) {
      _scale.animateWith(SpringSimulation(AppMotion.liquidSnapSpring, widget.from, 1, 0));
    }
  }

  @override
  void dispose() {
    _scale.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AppMotion.reduced(context)
      ? widget.child : ScaleTransition(scale: _scale, child: widget.child);
}

/// 将 `AppMotion.liquidSnapSpring` 物理弹簧在 0.48s 窗口内的归一化轨迹封装为 Flutter `Curve`。
class LiquidSnapCurve extends Curve {
  const LiquidSnapCurve();
  static final _spring = SpringSimulation(AppMotion.liquidSnapSpring, 0, 1, 0);
  @override
  double transformInternal(double t) => _spring.x(t * .48);
}
