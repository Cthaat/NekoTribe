// 安全返回导航按钮：解决 Web 刷新或深链直达二级页面时导航栈为空导致返回失效的问题。
// 按 `GoRouter` 返回栈 -> 原生 `Navigator` 返回栈 -> 兜底路由 `fallbackRoute` 的三级顺序执行跳转。

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

/// Back navigation button that safely falls back to [fallbackRoute] when
/// a secondary screen is opened directly without an active back stack.
/// 安全返回按钮：优先出栈当前路由，无历史栈可退时兜底导航到 `fallbackRoute`（默认 `/feed`）。
class SafeBackButton extends StatelessWidget {
  const SafeBackButton({
    super.key,
    this.fallbackRoute = '/feed',
    this.icon = Icons.arrow_back_rounded,
    this.tooltip,
  });

  final String fallbackRoute;
  final IconData icon;
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    return IconButton(
      tooltip: tooltip ?? MaterialLocalizations.of(context).backButtonTooltip,
      icon: Icon(icon),
      onPressed: () {
        // 1. 优先使用 GoRouter 自身的路由栈回退
        final router = GoRouter.maybeOf(context);
        if (router != null && router.canPop()) {
          router.pop();
          return;
        }
        // 2. 兼容由原生 Navigator 压入的页面/弹窗，允许 PopScope 拦截
        final navigator = Navigator.of(context);
        if (navigator.canPop()) {
          navigator.maybePop();
          return;
        }
        // 3. 深链直达无返回栈时重定向到安全首页路由，避免停留在死胡同
        router?.go(fallbackRoute);
      },
    );
  }
}
