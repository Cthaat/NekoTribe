// 主题种子色选择器组件：以流式圆形色块呈现 `AppTheme.seedOptions` 预设色板，
// 结合 `Pressable` 按压缩放、触觉反馈与双环选中态动画，供外观设置页切换全局主色调。

import 'package:flutter/material.dart';

import '../i18n/app_localizations.dart';
import '../motion/pressable.dart';
import 'app_theme.dart';
import 'tokens.dart';

/// 主题种子色板选择器，渲染所有预设品牌色并在点击时回调目标色值。
class ThemeColorPicker extends StatelessWidget {
  const ThemeColorPicker({
    super.key,
    required this.selected,
    required this.onSelected,
  });

  /// 当前已激活的种子色（兼容旧版默认蓝 `0xFF2563EB` 的等价高亮判定）。
  final Color selected;

  /// 用户点选某个色块时触发的回调。
  final ValueChanged<Color> onSelected;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    // 依据无障碍减动效偏好解析缩放与外环过渡时长。
    final duration = AppMotion.resolve(context, AppMotion.fast);
    final surface = Theme.of(context).colorScheme.surface;
    return Wrap(
      spacing: 10,
      runSpacing: 10,
      children: [
        for (final option in AppTheme.seedOptions)
          _SwatchItem(
            option: option,
            label: l10n.t(option.labelKey),
            // 除精确匹配 ARGB 外，将历史旧版默认蓝视为与当前默认蓝等价选中，避免老用户升级后无选中项。
            selected:
                selected.toARGB32() == option.color.toARGB32() ||
                (option.color.toARGB32() ==
                        AppTheme.defaultSeedColor.toARGB32() &&
                    selected.toARGB32() == 0xFF2563EB),
            duration: duration,
            surface: surface,
            onTap: () => onSelected(option.color),
          ),
      ],
    );
  }
}

/// 单个圆形色板按钮：组合无障碍语义、按压阻尼缩放、选中态轻微放大与同色外描边留白双环。
class _SwatchItem extends StatelessWidget {
  const _SwatchItem({
    required this.option,
    required this.label,
    required this.selected,
    required this.duration,
    required this.surface,
    required this.onTap,
  });

  final ThemeSeedOption option;
  final String label;
  final bool selected;
  final Duration duration;
  final Color surface;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    // `Tooltip` 排除语义树，由内层 `Semantics` 统一播报按钮角色与选中状态，避免读屏重复。
    return Tooltip(
      message: label,
      excludeFromSemantics: true,
      child: Semantics(
        button: true,
        selected: selected,
        label: label,
        child: Pressable(
          scale: 0.90,
          haptic: HapticKind.selection,
          onTap: onTap,
          child: AnimatedScale(
            scale: selected ? 1.08 : 1.0,
            duration: duration,
            curve: AppMotion.emphasizedDecelerate,
            child: AnimatedContainer(
              duration: duration,
              curve: AppMotion.emphasizedDecelerate,
              width: 42,
              height: 42,
              // 外圈采用 `surface` 背景留白 + 2.5px 描边，选中时呈现双环隔离效果。
              padding: const EdgeInsets.all(2.5),
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: surface,
                border: Border.all(
                  color: selected ? option.color : Colors.transparent,
                  width: 2.5,
                ),
              ),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  color: option.color,
                  shape: BoxShape.circle,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
