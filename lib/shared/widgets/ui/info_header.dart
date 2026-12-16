// 卡片与统计区块单行标题头组件 `InfoHeader`，统一前缀主题图标、单行省略标题与可选尾部操作位样式。
// 被 `StatTile` 及各详情/仪表盘卡片复用，确保信息层级排版一致。

import 'package:flutter/material.dart';
import '../../theme/tokens.dart';

/// 通用单行信息标题栏：左侧展示 `primary` 色图标，中间自动伸缩并单行省略 `title`，右侧按需挂载 `trailing`。
class InfoHeader extends StatelessWidget {
  const InfoHeader({
    super.key,
    required this.icon,
    required this.title,
    this.trailing,
  });

  final IconData icon;
  final String title;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      children: [
        Icon(icon, size: 18, color: theme.colorScheme.primary),
        const SizedBox(width: AppGap.sm),
        Expanded(
          child: Text(
            title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.titleSmall?.copyWith(
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
        if (trailing case final widget?) widget,
      ],
    );
  }
}
