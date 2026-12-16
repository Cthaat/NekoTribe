// 设置页分组容器 `SettingsGroup` 与标准行组件 `SettingsTile`：统一偏好设置与账号管理页的视觉分组结构。
// 组内各行共享超椭圆圆角卡片外观并自动插入左侧缩进分割线，与 `SettingsTile` 的图标槽对齐。

import 'package:flutter/material.dart';
import '../../theme/tokens.dart';

/// 设置分组区块：上方渲染小号分组标题，下方以圆角卡片包裹多个设置项并自动插入组内分割线。
class SettingsGroup extends StatelessWidget {
  const SettingsGroup({
    super.key,
    required this.title,
    required this.children,
  });

  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final social = SocialColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(4, AppGap.xl, 4, AppGap.sm),
          child: Text(
            title,
            style: theme.textTheme.labelMedium?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
              fontSize: 12.5,
              fontWeight: FontWeight.w600,
              letterSpacing: 0.1,
            ),
          ),
        ),
        // 暗色主题以极细微白边区隔层级且去阴影，亮色主题改用柔和环境阴影呈现浮起感
        Container(
          decoration: ShapeDecoration(
            color: social.surfaceCard,
            shape: RoundedSuperellipseBorder(
              borderRadius: BorderRadius.circular(AppRadius.card),
              side: isDark
                  ? BorderSide(
                      color: Colors.white.withValues(alpha: 0.055),
                      width: 0.8,
                    )
                  : BorderSide.none,
            ),
            shadows: isDark
                ? const <BoxShadow>[]
                : const <BoxShadow>[
                    BoxShadow(
                      color: Color(0x080F172A),
                      blurRadius: 8,
                      offset: Offset(0, 2),
                    ),
                  ],
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              // 仅在相邻子项之间插入分割线，左侧 52px 缩进跳过前导图标列
              for (var i = 0; i < children.length; i++) ...[
                if (i > 0)
                  Divider(
                    indent: 52,
                    endIndent: 16,
                    height: 1,
                    thickness: 1,
                    color: social.divider,
                  ),
                children[i],
              ],
            ],
          ),
        ),
      ],
    );
  }
}

/// 配合 `SettingsGroup` 使用的标准设置项行，固定最小高度 52px 并统一 20px 前置图标样式。
class SettingsTile extends StatelessWidget {
  const SettingsTile({
    super.key,
    required this.icon,
    required this.title,
    this.subtitle,
    this.trailing,
    this.leadingColor,
    this.onTap,
  });

  final IconData icon;
  final Widget title;
  final Widget? subtitle;
  final Widget? trailing;
  final Color? leadingColor;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return ListTile(
      shape: const RoundedRectangleBorder(),
      minTileHeight: 52,
      leading: Icon(
        icon,
        size: 20,
        color: leadingColor ?? scheme.onSurfaceVariant,
      ),
      title: title,
      subtitle: subtitle,
      trailing: trailing,
      onTap: onTap,
    );
  }
}
