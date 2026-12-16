// 移动端主标签栏配置、跨标签切换方向追踪与方向感知页面转场实现。
// `app_shell.dart` 读取 `mobilePrimaryTabs` 渲染底部导航栏并在点击前调用 `prepare` 预置滑动方向；
// `app_router.dart` 在 `ShellRoute` 中通过 `buildDirectionalTabPage` 构建标签页，并挂载 `observe` 同步深链、重定向与返回出栈。
// 约束：仅在窄屏（`< AppBreakpoints.medium`）且未启用减少动态模式时应用横向位移，宽屏退化为原地微淡入。

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../theme/tokens.dart';
import '../widgets/responsive.dart';

/// 移动端底部导航栏主标签有序配置，四元组依次为 `(路由路径, 未选中图标, 选中图标, 国际化文案键)`。
/// 列表顺序同时决定相邻或跨项切换时的左右滑动方向。
const mobilePrimaryTabs = [
  ('/feed', Icons.home_outlined, Icons.home_rounded, 'tab.home'),
  ('/groups', Icons.groups_outlined, Icons.groups_rounded, 'group.title'),
  (
    '/notifications',
    Icons.notifications_outlined,
    Icons.notifications_rounded,
    'tab.notifications',
  ),
  (
    '/chat',
    Icons.chat_bubble_outline_rounded,
    Icons.chat_bubble_rounded,
    'tab.messages',
  ),
  ('/me', Icons.person_outline_rounded, Icons.person_rounded, 'tab.profile'),
];

/// 将路由路径 `location` 映射到 `mobilePrimaryTabs` 中的主标签索引；非主标签路由返回 `null`（移动端据此隐藏底栏）。
int? mobilePrimaryTabIndexOf(String location) {
  final path = Uri.tryParse(location)?.path;
  // 群组静态子标签页统一归并到 `/groups`，保持底栏选中态稳定且不误隐藏底栏。
  final root = switch (path) {
    '/groups/discover' || '/groups/my' || '/groups/invites' => '/groups',
    _ => path,
  };
  final index = mobilePrimaryTabs.indexWhere((tab) => tab.$1 == root);
  return index < 0 ? null : index;
}

/// 追踪移动端主标签最近一次停留位置与当前切换方向，供 `buildDirectionalTabPage` 统一进退场方向。
class TabTransitionTracker {
  int? _lastPrimaryIndex;
  int _direction = 0;

  /// 当前转场方向：`1` 表示向右切到更大索引，`-1` 表示向左切到更小索引，`0` 表示无方向渐变。
  int get direction => _direction;

  /// 在主动点击底栏触发 `context.go` 前预先计算方向，确保同步执行的 `pageBuilder` 立即读到正确方向。
  void prepare(String location) {
    _direction = _directionTo(mobilePrimaryTabIndexOf(location));
  }

  // 仅当起止页面均为有效主标签时返回索引差符号；任一端非主标签时返回 `0` 避免无意义横滑。
  int _directionTo(int? next) {
    final previous = _lastPrimaryIndex;
    return next == null || previous == null ? 0 : (next - previous).sign;
  }

  /// 订阅 `GoRouter` 的 `routerDelegate` 变更以同步导航方向，返回清理回调供外部在销毁时解绑。
  // The delegate also sees deep links, redirects and pops, including when a
  // previously built page is uncovered without invoking its pageBuilder.
  VoidCallback observe(GoRouter router) {
    final delegate = router.routerDelegate;
    RouteMatch? previousMatch;
    void update() {
      final match = delegate.currentConfiguration.lastOrNull;
      // 路由匹配对象未变化时忽略重复通知，防止误把当前方向重置为 `0`。
      if (previousMatch == match) return;
      previousMatch = match;
      final next = match == null
          ? null
          : mobilePrimaryTabIndexOf(match.matchedLocation);
      // 必须先基于旧 `_lastPrimaryIndex` 计算方向，再更新基准索引。
      _direction = _directionTo(next);
      _lastPrimaryIndex = next;
    }

    update();
    delegate.addListener(update);
    return () => delegate.removeListener(update);
  }
}

/// 为 `ShellRoute` 内的主标签页构造方向感知的 `CustomTransitionPage`，支持滑入滑出与连续切页中断平滑衔接。
CustomTransitionPage<void> buildDirectionalTabPage(
  BuildContext context,
  GoRouterState state,
  TabTransitionTracker tracker,
  Widget child,
) {
  final duration = AppMotion.resolve(
    context,
    const Duration(milliseconds: 280),
  );
  return CustomTransitionPage<void>(
    key: state.pageKey,
    transitionDuration: duration,
    reverseTransitionDuration: duration,
    child: child,
    transitionsBuilder: (context, animation, secondaryAnimation, child) {
      // 减少动态模式下直接返回子视图，跳过所有位移动画与渐变。
      if (AppMotion.reduced(context)) return child;
      // 宽屏侧栏为纵向排布，强制方向为 `0`（仅微淡入），避免点击纵向导航却横向滑动的割裂感。
      final dir = MediaQuery.sizeOf(context).width < AppBreakpoints.medium
          ? tracker.direction
          : 0;
      // 替换/压栈驱动旧页的 `secondaryAnimation`，出栈则反转旧页主动画与露出页的次动画；
      // 通过 `covered != reversing` 统一区分当前页面处于“退场”还是“进场”，并将反转进度归一化到 `0..1`。
      // A replacement/push drives the old page's secondary animation. On a
      // pop the old page reverses its primary and the revealed page its secondary.
      final covered = !secondaryAnimation.isDismissed;
      final active = covered ? secondaryAnimation : animation;
      final reversing = active.status == AnimationStatus.reverse;
      final outgoing = covered != reversing;
      final progress = AppMotion.glideCurve.transform(
        reversing ? 1 - active.value : active.value,
      );
      return _TabTransitionFrame(
        direction: dir,
        progress: progress,
        outgoing: outgoing,
        child: child,
      );
    },
  );
}

// 承载单页标签转场位移与透明度的有状态包装器；在进场被快速二次切换打断转为退场时缓存当前帧起点，消除跳变闪烁。
class _TabTransitionFrame extends StatefulWidget {
  const _TabTransitionFrame({
    required this.direction,
    required this.progress,
    required this.outgoing,
    required this.child,
  });

  final int direction;
  final double progress;
  final bool outgoing;
  final Widget child;

  // 进场页从目标方向 `32%` 屏宽处滑入归零；无方向模式仅做 `0.86 -> 1.0` 轻量淡入。
  double get enteringX => direction * .32 * (1 - progress);
  double get enteringOpacity =>
      direction == 0 ? .86 + .14 * progress : progress;

  @override
  State<_TabTransitionFrame> createState() => _TabTransitionFrameState();
}

class _TabTransitionFrameState extends State<_TabTransitionFrame> {
  double _exitStartX = 0;
  double _exitStartOpacity = 1;

  @override
  void didUpdateWidget(_TabTransitionFrame oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.outgoing && !oldWidget.outgoing) {
      // 当进场尚未结束就被下一次切页打断时，锁存当前视觉位移与透明度作为退场起点。
      // Preserve the displayed frame if another tab interrupts this entrance.
      _exitStartX = oldWidget.enteringX;
      _exitStartOpacity = oldWidget.enteringOpacity;
    }
  }

  @override
  Widget build(BuildContext context) {
    // 退场页从锁存起点沿反方向缓退 `22%` 屏宽并微降透明度（最多降 `14%`），与进场页形成柔和视差。
    final x = widget.outgoing
        ? _exitStartX - widget.direction * .22 * widget.progress
        : widget.enteringX;
    final opacity = widget.outgoing
        ? _exitStartOpacity * (1 - .14 * widget.progress)
        : widget.enteringOpacity;
    return FractionalTranslation(
      translation: Offset(widget.direction == 0 ? 0 : x, 0),
      child: FadeTransition(
        opacity: AlwaysStoppedAnimation(opacity),
        child: widget.child,
      ),
    );
  }
}
