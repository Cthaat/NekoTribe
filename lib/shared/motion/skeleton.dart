// 加载态骨架屏组件库：提供基础扫光占位块 `ShimmerBox`、帖子/列表项骨架以及骨架到内容的无闪跳淡入过渡 `SkeletonCrossFade`。
// 与 `SocialColors` 及 `AppMotion` 协同，页面不可见或减少动态开启时自动停止 Ticker 以节省能耗。

import 'package:flutter/material.dart';

import '../theme/tokens.dart';

/// 轻量级斜向扫光骨架占位块。
///
/// 当 `animate` 为 `false`、当前路由关闭 `TickerMode` 或用户开启减少动态时，自动释放控制器并回退为静态纯色占位块。
/// Lightweight shimmer block for loading skeletons.
class ShimmerBox extends StatefulWidget {
  const ShimmerBox({
    super.key,
    this.width,
    required this.height,
    this.borderRadius = const BorderRadius.all(Radius.circular(8)),
    this.animate = true,
  });

  final double? width;
  final double height;
  final BorderRadius borderRadius;
  final bool animate;

  @override
  State<ShimmerBox> createState() => _ShimmerBoxState();
}

class _ShimmerBoxState extends State<ShimmerBox>
    with TickerProviderStateMixin {
  AnimationController? _controller;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _syncTicker();
  }

  @override
  void didUpdateWidget(covariant ShimmerBox oldWidget) {
    super.didUpdateWidget(oldWidget);
    _syncTicker();
  }

  // 按当前可见性与无障碍动态设置按需创建或销毁循环控制器，避免后台页面空转掉帧。
  void _syncTicker() {
    final shouldAnimate =
        widget.animate &&
        TickerMode.valuesOf(context).enabled &&
        !AppMotion.reduced(context);
    if (shouldAnimate) {
      _controller ??= AnimationController(
        vsync: this,
        duration: const Duration(milliseconds: 1100),
      )..repeat();
    } else {
      _controller?.dispose();
      _controller = null;
    }
  }

  @override
  void dispose() {
    _controller?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final social = SocialColors.of(context);
    Widget box([Gradient? gradient]) => Container(
      width: widget.width,
      height: widget.height,
      decoration: BoxDecoration(
        color: social.surfaceSubtle,
        gradient: gradient,
        borderRadius: widget.borderRadius,
      ),
    );
    final controller = _controller;
    if (controller == null) return box();

    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        // 将进度 `[0, 1]` 映射到 `[-2, 2]`，使斜向高光带从容器左侧之外扫过至右侧之外。
        final x = controller.value * 4 - 2;
        return box(LinearGradient(
          begin: Alignment(x - 0.8, -0.55),
          end: Alignment(x + 0.8, 0.55),
          colors: [social.surfaceSubtle, social.surfaceHover, social.surfaceSubtle],
        ));
      },
    );
  }
}

/// 与时间线 `PostCard` 几何结构对齐的无边框 L1 Bento 帖子骨架卡片（头像、作者行、正文占位及互动栏）。
/// Borderless L1 Bento timeline post skeleton matching the PostCard layout.
class PostSkeleton extends StatelessWidget {
  const PostSkeleton({super.key, this.animate = true});

  final bool animate;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final social = SocialColors.of(context);
    return Container(
      decoration: BoxDecoration(
        color: social.surfaceCard,
        borderRadius: BorderRadius.circular(AppRadius.card),
        boxShadow: isDark
            ? const <BoxShadow>[]
            : const <BoxShadow>[
                BoxShadow(
                  color: Color(0x080F172A),
                  blurRadius: 8,
                  offset: Offset(0, 2),
                ),
              ],
      ),
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ShimmerBox(
            width: 40,
            height: 40,
            borderRadius: const BorderRadius.all(Radius.circular(999)),
            animate: animate,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    ShimmerBox(width: 96, height: 14, animate: animate),
                    const SizedBox(width: 8),
                    ShimmerBox(width: 68, height: 12, animate: animate),
                  ],
                ),
                const SizedBox(height: 10),
                ShimmerBox(
                  width: double.infinity,
                  height: 14,
                  animate: animate,
                ),
                const SizedBox(height: 8),
                FractionallySizedBox(
                  widthFactor: 0.72,
                  child: ShimmerBox(height: 14, animate: animate),
                ),
                const SizedBox(height: 14),
                Row(
                  children: [
                    ShimmerBox(width: 36, height: 12, animate: animate),
                    const SizedBox(width: 20),
                    ShimmerBox(width: 36, height: 12, animate: animate),
                    const SizedBox(width: 20),
                    ShimmerBox(width: 36, height: 12, animate: animate),
                    const Spacer(),
                    ShimmerBox(width: 24, height: 12, animate: animate),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 通用用户/群组/通知列表行骨架占位组件（圆形头像 + 两行标题 + 右侧胶囊操作占位）。
class ListTileSkeleton extends StatelessWidget {
  const ListTileSkeleton({super.key, this.animate = true});

  final bool animate;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: [
          ShimmerBox(
            width: 40,
            height: 40,
            borderRadius: const BorderRadius.all(Radius.circular(999)),
            animate: animate,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ShimmerBox(width: 108, height: 13, animate: animate),
                const SizedBox(height: 6),
                ShimmerBox(width: 72, height: 11, animate: animate),
              ],
            ),
          ),
          ShimmerBox(
            width: 56,
            height: 28,
            borderRadius: const BorderRadius.all(Radius.circular(999)),
            animate: animate,
          ),
        ],
      ),
    );
  }
}

/// 骨架态与真实内容态之间的交叉淡入容器。
///
/// 加载结束时保持旧骨架可见并由新内容在其上方平滑淡入；当页面重新进入 `loading` 状态时，
/// 立即丢弃正在退场的旧数据视图以避免重影，并在退场期间屏蔽指针事件防止误触。
/// Keep the outgoing skeleton visible while the next state dissolves in.
/// Mounted data is discarded immediately when a screen re-enters loading.
class SkeletonCrossFade extends StatelessWidget {
  const SkeletonCrossFade({super.key, required this.loading, required this.child});
  static const _loadingKey = ValueKey<Object>(true);
  final bool loading;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (AppMotion.reduced(context)) return child;
    return AnimatedSwitcher(
      duration: const Duration(milliseconds: 180),
      // 顶对齐层叠新旧子树并透传父级约束，避免加载切换时页面高度跳变或居中偏移。
      layoutBuilder: (current, previous) => Stack(
        alignment: Alignment.topCenter, fit: StackFit.passthrough,
        children: [...previous, ?current],
      ),
      transitionBuilder: (child, animation) => FadeTransition(
        opacity: animation,
        child: AnimatedBuilder(animation: animation, child: child, builder: (_, inner) {
          // 仅允许退场中的骨架保留淡出；非骨架数据视图重新进入加载态时立即折叠，避免旧数据残留。
          if (animation.status == AnimationStatus.reverse && child.key != _loadingKey) {
            return const SizedBox.shrink();
          }
          // 退场过渡期屏蔽点击，防止用户点中即将消失的层。
          return IgnorePointer(ignoring: animation.status == AnimationStatus.reverse, child: inner);
        }),
      ),
      // 加载态固定复用 `_loadingKey`，非加载态按内容类型区分，确保状态切换稳定触发过渡。
      child: KeyedSubtree(key: loading ? _loadingKey : ValueKey(child.runtimeType), child: child),
    );
  }
}
