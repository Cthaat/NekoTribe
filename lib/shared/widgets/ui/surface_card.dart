// 应用全局一级 Bento 表面卡片容器 `SurfaceCard`：统一圆角形态、选中态描边、明暗主题层级与点击微交互。
// 亮色模式通过双层微弱阴影建立表面抬升感，暗色模式去除外阴影并改用 0.055 透明度细描边区隔背景。

import '../../motion/pressable.dart';
import 'package:flutter/material.dart';

import '../../theme/tokens.dart';

/// Borderless L1 tonal Bento container with subtle light-mode ambient lift,
/// a hairline dark-mode edge (`0.055` white) and zero dark outer shadow.
/// 通用内容卡片容器：支持 `selected` 选中高亮、`onTap` 可交互按压反馈及自定义内外边距、圆角与背景色。
class SurfaceCard extends StatelessWidget {
  const SurfaceCard({
    super.key,
    required this.child,
    this.onTap,
    this.selected = false,
    this.padding = const EdgeInsets.all(AppGap.lg),
    this.radius = AppRadius.card,
    this.color,
    this.margin,
  });

  final Widget child;
  final VoidCallback? onTap;
  final bool selected;
  final EdgeInsetsGeometry padding;
  final double radius;
  final Color? color;
  final EdgeInsetsGeometry? margin;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final social = SocialColors.of(context);
    // 边框样式按 选中态主色描边 -> 暗色极细亮边 -> 亮色无边框 的优先级解析
    final shape = RoundedSuperellipseBorder(
      borderRadius: BorderRadius.circular(radius),
      side: selected
          ? BorderSide(
              color: theme.colorScheme.primary.withValues(alpha: 0.45),
              width: 1.5,
            )
          : isDark
          ? BorderSide(
              color: Colors.white.withValues(alpha: 0.055),
              width: 0.8,
            )
          : BorderSide.none,
    );
    final resolvedColor =
        color ?? (selected ? social.primarySoft : social.surfaceCard);

    // 暗色模式不施加外部阴影，避免在深色底面上产生浑浊光晕；亮色模式叠加近景与环境双层微阴影
    final shadows = isDark
        ? const <BoxShadow>[]
        : const <BoxShadow>[
            BoxShadow(
              color: Color(0x080F172A),
              blurRadius: 8,
              offset: Offset(0, 2),
            ),
            BoxShadow(
              color: Color(0x050F172A),
              blurRadius: 1,
              offset: Offset(0, 1),
            ),
          ];

    final card = Container(
      decoration: ShapeDecoration(
        color: resolvedColor,
        shape: shape,
        shadows: shadows,
      ),
      clipBehavior: Clip.antiAlias,
      child: Padding(padding: padding, child: child),
    );
    // 仅当传入 onTap 时外包 Pressable，避免静态展示卡片产生多余的点击/悬停反馈
    final interactive = onTap == null ? card : Pressable(
      onTap: onTap,
      borderRadius: BorderRadius.circular(radius),
      hoverColor: theme.colorScheme.primary.withValues(alpha: 0.045),
      child: card,
    );
    return margin == null ? interactive : Padding(padding: margin!, child: interactive);
  }
}
