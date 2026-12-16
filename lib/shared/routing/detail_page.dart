// 详情页专用路由与侧滑转场实现，供 `app_router.dart` 中的帖子详情、群组详情与聊天会话页复用。
// 在 Android/Windows 上启用带轻量弹簧收尾的 Cupertino 风格横向转场，并在 Web 与减少动态模式下分别遵循原生习惯与零时长降级。

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';

import '../theme/tokens.dart';

/// 详情页专用 `MaterialPage` 封装，按运行平台与减少动态设置选择对应的路由转场实现。
class DetailPage extends MaterialPage<void> {
  const DetailPage({required super.key, required super.child, super.name, super.arguments, super.restorationId});

  @override
  Route<void> createRoute(BuildContext context) {
    final reduced = AppMotion.reduced(context);
    // Web 端常规模式沿用浏览器友好的默认材质路由；无障碍减少动态统一走零时长 `_DetailRoute`。
    if (kIsWeb && !reduced) return super.createRoute(context);
    if (reduced) return _DetailRoute(this, reduced: true);
    // Android 与 Windows 统一采用自定义横向侧滑路由，iOS/macOS 等平台复用系统原生转场。
    return switch (Theme.of(context).platform) {
      TargetPlatform.android || TargetPlatform.windows => _DetailRoute(this),
      _ => super.createRoute(context),
    };
  }
}

// 继承 `CupertinoPageRoute` 以复用边缘滑动返回和下层页面委托视差，并在正向推入时附加微幅弹簧收尾偏移。
class _DetailRoute extends CupertinoPageRoute<void> {
  _DetailRoute(DetailPage page, {this.reduced = false}) : super(settings: page, builder: (_) => page.child);

  @override
  Duration get transitionDuration => reduced ? Duration.zero : super.transitionDuration;

  @override
  Duration get reverseTransitionDuration => reduced ? Duration.zero : super.reverseTransitionDuration;

  final bool reduced;

  @override
  Widget buildContent(BuildContext context) => (settings as DetailPage).child;

  // 控制下层页面在上方压入详情页时的协同位移：减少动态模式下禁用视差直接透传。
  @override
  DelegatedTransitionBuilder? get delegatedTransition =>
      (context, animation, secondary, snapshot, child) => AppMotion.reduced(context)
      ? child
      : CupertinoPageTransition.delegatedTransition(context, animation, secondary, snapshot, child);

  @override
  Widget buildTransitions(
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
    Widget child,
  ) {
    // 减少动态模式下将进退场动画固定为终态/初始态，避免任何位移或渐变。
    if (AppMotion.reduced(context)) {
      return super.buildTransitions(context, kAlwaysCompleteAnimation, kAlwaysDismissedAnimation, child);
    }
    // 交互式侧滑返回时保持严格线性跟手；仅在正向推入（`forward`）时叠加弹簧残差以提供轻微回弹收敛感。
    // Keep interactive pops linear. The small settling offset is push-only.
    final settle = !popGestureInProgress && animation.status == AnimationStatus.forward
        ? _settle.x(animation.value * 0.5) - animation.value
        : 0.0;
    final direction = Directionality.of(context) == TextDirection.ltr ? 1 : -1;
    return super.buildTransitions(
      context,
      animation,
      secondaryAnimation,
      FractionalTranslation(translation: Offset(-0.04 * direction * settle, 0), child: child),
    );
  }

  static final _settle = SpringSimulation(AppMotion.liquidSnapSpring, 0, 1, 0);
}
