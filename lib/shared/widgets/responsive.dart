// 响应式布局断点与居中定宽容器：统一全应用手机/平板/桌面端视口分级规则，
// 并提供 `ContentColumn` 与 `ContentScrollView` 限制主内容区最大宽度，避免宽屏下内容过度拉伸。

import 'package:flutter/material.dart';

/// Breakpoint helpers used across the app.
/// 全局视口宽度断点与内容列最大宽度常量，供导航壳层与各业务页判定布局形态。
class AppBreakpoints {
  AppBreakpoints._();

  /// Below this width we treat the layout as compact (phone / narrow window).
  /// 紧凑布局阈值（600px 以下按手机或窄窗口处理）。
  static const double compact = 600;

  /// Side rail navigation enables at this width.
  /// 中等布局阈值（达到 800px 时启用侧边导航栏）。
  static const double medium = 800;

  /// Extended labels on the rail enable at this width.
  /// 展开布局阈值（达到 1100px 时侧边导航栏展开文字标签）。
  static const double expanded = 1100;

  /// Maximum width for primary content columns (feed, profile, settings).
  /// 主内容列默认最大宽度（信息流、个人主页、设置页）。
  static const double contentMaxWidth = 640;

  /// Wider content cap for screens that benefit from extra room (search,
  /// moderation tables).
  /// 宽内容列最大宽度（搜索结果、审核表格等需要更宽空间的页面）。
  static const double wideContentMaxWidth = 920;

  /// 当前视口是否处于紧凑宽度区间（`< 600px`）。
  static bool isCompact(BuildContext context) =>
      MediaQuery.sizeOf(context).width < compact;

  /// 当前视口是否达到中等及以上宽度（`>= 800px`）。
  static bool isMedium(BuildContext context) =>
      MediaQuery.sizeOf(context).width >= medium;

  /// 当前视口是否达到宽屏展开阈值（`>= 1100px`）。
  static bool isExpanded(BuildContext context) =>
      MediaQuery.sizeOf(context).width >= expanded;
}

/// Constrains its child to a sensible maximum width and centres it. Use for
/// the main column inside feed-style screens so that content does not stretch
/// edge-to-edge on desktop windows.
/// 顶部居中并限制最大宽度的静态内容列容器，适合包装单栏表单或详情页主体。
class ContentColumn extends StatelessWidget {
  const ContentColumn({
    super.key,
    required this.child,
    this.maxWidth = AppBreakpoints.contentMaxWidth,
    this.horizontalPadding = 16,
  });

  final Widget child;
  final double maxWidth;
  final double horizontalPadding;

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: Padding(
          padding: EdgeInsets.symmetric(horizontal: horizontalPadding),
          child: child,
        ),
      ),
    );
  }
}

/// A scrollable column that auto-applies the [ContentColumn] constraint.
/// Drop-in replacement for a `ListView` when you want max-width content but
/// still need scroll behaviour, padding and a refresh indicator support via
/// child wrapping.
/// 内置居中最大宽度约束的可滚动列表容器，基于 `CustomScrollView` + `SliverList` 封装固定子组件列表。
class ContentScrollView extends StatelessWidget {
  const ContentScrollView({
    super.key,
    required this.slivers,
    this.controller,
    this.maxWidth = AppBreakpoints.contentMaxWidth,
    this.padding = const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
    this.physics,
  });

  final List<Widget> slivers;
  final ScrollController? controller;
  final double maxWidth;
  final EdgeInsetsGeometry padding;
  final ScrollPhysics? physics;

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: CustomScrollView(
          controller: controller,
          physics: physics,
          slivers: [
            SliverPadding(
              padding: padding,
              sliver: SliverList(
                delegate: SliverChildListDelegate.fixed(slivers),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
