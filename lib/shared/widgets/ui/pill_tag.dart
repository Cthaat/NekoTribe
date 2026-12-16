// 胶囊标签组件 `PillTag` 及色调枚举 `PillTagTone`：用于分类标签、状态徽标与在线人数指示等紧凑信息展示。
// 支持强调色、次级柔和色与在线状态色三种主题语义，可选点击回调并自动裁切水波纹边界。

import 'package:flutter/material.dart';

import '../../theme/tokens.dart';

/// 胶囊标签配色语义：`accent` 主色强调、`subtle` 低调次级、`online` 在线状态（无图标时自动附带状态圆点）。
enum PillTagTone { accent, subtle, online }

/// 圆角胶囊形态标签组件，提供默认强调样式以及 `.online` / `.subtle` 便捷命名构造器。
class PillTag extends StatelessWidget {
  const PillTag({
    super.key,
    required this.label,
    this.icon,
    this.onTap,
    this.tone = PillTagTone.accent,
  });

  /// 创建在线状态胶囊标签，未显式传入 `icon` 时在文案左侧渲染绿色/主题在线圆点。
  const PillTag.online({
    super.key,
    required this.label,
    this.icon,
    this.onTap,
  }) : tone = PillTagTone.online;

  /// 创建低对比度次级信息胶囊标签，适合元信息或辅助标记。
  const PillTag.subtle({
    super.key,
    required this.label,
    this.icon,
    this.onTap,
  }) : tone = PillTagTone.subtle;

  final String label;
  final IconData? icon;
  final VoidCallback? onTap;
  final PillTagTone tone;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    const shape = StadiumBorder();
    // 按色调枚举从主题配色与扩展色板中解析背景色与前景色
    final (bg, fg) = switch (tone) {
      PillTagTone.accent => (social.primarySoft, scheme.primary),
      PillTagTone.subtle => (social.surfaceSubtle, scheme.onSurfaceVariant),
      PillTagTone.online => (social.statusOnlineBg, social.statusOnlineFg),
    };
    return Material(
      color: bg,
      shape: shape,
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        customBorder: shape,
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              // 显式图标优先展示；否则在 online 语义下回退为 7px 实心在线状态圆点
              if (icon case final value?) ...[
                Icon(value, size: 13, color: fg),
                const SizedBox(width: 4),
              ] else if (tone == PillTagTone.online) ...[
                Container(
                  width: 7,
                  height: 7,
                  decoration: BoxDecoration(color: fg, shape: BoxShape.circle),
                ),
                const SizedBox(width: 5),
              ],
              Text(
                label,
                style: theme.textTheme.labelMedium?.copyWith(
                  color: fg,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
