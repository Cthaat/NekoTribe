// 单指标统计磁贴组件 `StatTile`：组合 `SurfaceCard`、`InfoHeader` 与等宽大号数值展示，
// 用于账号概览、审核数据与个人统计面板，并支持 `nested` 嵌套样式自动切换圆角与底色。

import 'package:flutter/material.dart';
import '../../theme/tokens.dart';
import 'info_header.dart';
import 'surface_card.dart';

/// 指标统计卡片：上方显示图标与标签 `label`，下方以等宽数字字体突出展示 `value`。
/// 当 `nested` 为 `true`（嵌入父级卡片内）且未显式覆盖时，自动退让为 `AppRadius.tile` 圆角与 `surfaceSubtle` 次级底色。
class StatTile extends StatelessWidget {
  const StatTile({
    super.key,
    required this.icon,
    required this.label,
    required this.value,
    this.nested = false,
    this.radius,
    this.color,
  });

  final IconData icon;
  final String label;
  final String value;
  final bool nested;
  final double? radius;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    return SurfaceCard(
      // 嵌套在父卡片内时自动收缩圆角并采用次级表面色，拉开视觉层级
      radius: radius ?? (nested ? AppRadius.tile : AppRadius.card),
      color: color ?? (nested ? social.surfaceSubtle : null),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          InfoHeader(icon: icon, title: label),
          const SizedBox(height: AppGap.md),
          Text(
            value,
            style: theme.textTheme.headlineSmall?.copyWith(
              fontWeight: FontWeight.w700,
              // 启用等宽数字避免数值刷新或相邻磁贴对比时宽度错位
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ],
      ),
    );
  }
}
