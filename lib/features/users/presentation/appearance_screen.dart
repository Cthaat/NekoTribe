// 外观与个性化设置页面，集成实时 Liquid Glass 交互预览工作室与全局视觉/语言偏好控制。
// 通过 `themeProvider` 与 `localeProvider` 持久化并实时驱动玻璃强度、明暗主题、主题色、
// 字号、语言及紧凑模式变更，预览区同时提供局部互动控件验证玻璃质感与动画反馈。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/theme/app_theme.dart';
import '../../../shared/theme/theme_color_picker.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_controls.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/ui/settings_group.dart';
import '../../../shared/widgets/ui/surface_card.dart';

/// 外观与个性化设置页面。
class AppearanceScreen extends ConsumerStatefulWidget {
  const AppearanceScreen({super.key});

  @override
  ConsumerState<AppearanceScreen> createState() => _AppearanceScreenState();
}

/// `AppearanceScreen` 状态类，仅维护顶部预览画布的局部演示交互状态。
class _AppearanceScreenState extends ConsumerState<AppearanceScreen> {
  // 预览工作室内当前选中的演示选项卡（optics / physics）。
  String _studioTab = 'optics';
  // 预览按钮与滑动确认触发的交互脉冲计数，用于实时演示交互反馈。
  int _studioPulseCount = 0;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    final locale = ref.watch(localeProvider);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(fallbackRoute: '/me'),
        title: Text(l10n.t('settings.appearance.title')),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: EdgeInsets.fromLTRB(
              16,
              // 顶部预留透明 `LiquidGlassAppBar` 与系统状态栏安全区高度。
              kToolbarHeight + MediaQuery.paddingOf(context).top + 12,
              16,
              96,
            ),
            children: [
              // 实时预览卡片：叠加环境色块背景与多组 Liquid Glass 控件，即时反映下方偏好切换。
              SurfaceCard(
                radius: AppRadius.card,
                padding: const EdgeInsets.all(18),
                child: Column(
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(
                          l10n.t('appearance.preview_title'),
                          style: theme.textTheme.labelMedium?.copyWith(
                            color: scheme.onSurfaceVariant,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 10,
                            vertical: 4,
                          ),
                          decoration: BoxDecoration(
                            color: social.statusOnlineBg,
                            borderRadius: BorderRadius.circular(AppRadius.pill),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Container(
                                width: 6,
                                height: 6,
                                decoration: BoxDecoration(
                                  color: social.statusOnlineFg,
                                  shape: BoxShape.circle,
                                ),
                              ),
                              const SizedBox(width: 6),
                              Text(
                                l10n.t('appearance.studio.engine_impeller'),
                                style: theme.textTheme.labelSmall?.copyWith(
                                  color: social.statusOnlineFg,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 420),
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(AppRadius.canvas),
                        child: Container(
                          decoration: ShapeDecoration(
                            color: social.surfaceSubtle,
                            shape: RoundedSuperellipseBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.canvas,
                              ),
                            ),
                          ),
                          child: Stack(
                            children: [
                              Positioned(
                                top: -28,
                                left: -24,
                                child: Container(
                                  width: 128,
                                  height: 128,
                                  decoration: BoxDecoration(
                                    shape: BoxShape.circle,
                                    color: scheme.primary.withValues(
                                      alpha: 0.24,
                                    ),
                                  ),
                                ),
                              ),
                              Positioned(
                                top: 68,
                                right: -22,
                                child: Container(
                                  width: 112,
                                  height: 112,
                                  decoration: BoxDecoration(
                                    shape: BoxShape.circle,
                                    color: const Color(
                                      0xFF38BDF8,
                                    ).withValues(alpha: 0.22),
                                  ),
                                ),
                              ),
                              Padding(
                                padding: const EdgeInsets.all(14),
                                child: Column(
                                  mainAxisSize: MainAxisSize.min,
                                  crossAxisAlignment:
                                      CrossAxisAlignment.stretch,
                                  children: [
                                    Stack(
                                      clipBehavior: Clip.none,
                                      children: [
                                        LiquidGlassCard(
                                          radius: AppRadius.card,
                                          padding: const EdgeInsets.all(14),
                                          intensityOverride:
                                              themePreference.glassIntensity,
                                          child: Column(
                                            crossAxisAlignment:
                                                CrossAxisAlignment.stretch,
                                            children: [
                                              Row(
                                                crossAxisAlignment:
                                                    CrossAxisAlignment.start,
                                                children: [
                                                  AppAvatar(
                                                    url: null,
                                                    size: 36,
                                                    name: l10n.t(
                                                      'appearance.preview_sample_name',
                                                    ),
                                                    seed: 7,
                                                  ),
                                                  const SizedBox(width: 10),
                                                  Expanded(
                                                    child: Column(
                                                      crossAxisAlignment:
                                                          CrossAxisAlignment
                                                              .start,
                                                      children: [
                                                        Row(
                                                          children: [
                                                            Expanded(
                                                              child: Text(
                                                                l10n.t(
                                                                  'appearance.preview_sample_name',
                                                                ),
                                                                maxLines: 1,
                                                                overflow:
                                                                    TextOverflow
                                                                        .ellipsis,
                                                                style: theme
                                                                    .textTheme
                                                                    .labelLarge
                                                                    ?.copyWith(
                                                                      fontWeight:
                                                                          FontWeight
                                                                              .w600,
                                                                    ),
                                                              ),
                                                            ),
                                                            if (_studioPulseCount >
                                                                0)
                                                              Padding(
                                                                padding:
                                                                    const EdgeInsets.only(
                                                                      left: 6,
                                                                    ),
                                                                child: Text(
                                                                  '+$_studioPulseCount',
                                                                  style: theme
                                                                      .textTheme
                                                                      .labelSmall
                                                                      ?.copyWith(
                                                                        color: scheme
                                                                            .primary,
                                                                        fontWeight:
                                                                            FontWeight
                                                                                .w700,
                                                                      ),
                                                                ),
                                                              ),
                                                          ],
                                                        ),
                                                        const SizedBox(
                                                          height: 4,
                                                        ),
                                                        Text(
                                                          l10n.t(
                                                            'appearance.preview_sample_msg',
                                                          ),
                                                          style: theme
                                                              .textTheme
                                                              .bodySmall
                                                              ?.copyWith(
                                                                color: scheme
                                                                    .onSurfaceVariant,
                                                                height: 1.45,
                                                              ),
                                                        ),
                                                      ],
                                                    ),
                                                  ),
                                                ],
                                              ),
                                              const SizedBox(height: 10),
                                              Container(
                                                padding:
                                                    const EdgeInsets.symmetric(
                                                      horizontal: 10,
                                                      vertical: 8,
                                                    ),
                                                decoration: ShapeDecoration(
                                                  color: social.surfaceSubtle
                                                      .withValues(alpha: 0.72),
                                                  shape:
                                                      RoundedSuperellipseBorder(
                                                        borderRadius:
                                                            BorderRadius.circular(
                                                              AppRadius.tile,
                                                            ),
                                                      ),
                                                ),
                                                child: Row(
                                                  children: [
                                                    Container(
                                                      width: 8,
                                                      height: 8,
                                                      decoration: BoxDecoration(
                                                        color: scheme.primary,
                                                        shape: BoxShape.circle,
                                                      ),
                                                    ),
                                                    const SizedBox(width: 8),
                                                    Expanded(
                                                      child: Text(
                                                        l10n.t(
                                                          _studioTab == 'optics'
                                                              ? 'appearance.studio.tab_optics'
                                                              : 'appearance.studio.tab_physics',
                                                        ),
                                                        style: theme
                                                            .textTheme
                                                            .labelSmall
                                                            ?.copyWith(
                                                              color: scheme
                                                                  .onSurfaceVariant,
                                                            ),
                                                      ),
                                                    ),
                                                  ],
                                                ),
                                              ),
                                            ],
                                          ),
                                        ),
                                        Positioned(
                                          top: -8,
                                          right: -4,
                                          child: LiquidGlassBadge(
                                            label: l10n.t(
                                              'appearance.studio.badge',
                                            ),
                                            intensityOverride:
                                                themePreference.glassIntensity,
                                          ),
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 10),
                                    LiquidGlassSegmentedControl<String>(
                                      options: [
                                        (
                                          'optics',
                                          l10n.t(
                                            'appearance.studio.tab_optics',
                                          ),
                                        ),
                                        (
                                          'physics',
                                          l10n.t(
                                            'appearance.studio.tab_physics',
                                          ),
                                        ),
                                      ],
                                      selected: _studioTab,
                                      height: 36,
                                      onSelect: (value) =>
                                          setState(() => _studioTab = value),
                                    ),
                                    const SizedBox(height: 10),
                                    Wrap(
                                      spacing: 8,
                                      runSpacing: 8,
                                      children: [
                                        LiquidGlassButton(
                                          material: LiquidGlassMaterial.clear,
                                          size: LiquidGlassControlSize.sm,
                                          intensityOverride:
                                              themePreference.glassIntensity,
                                          onPressed: () => setState(
                                            () => _studioPulseCount++,
                                          ),
                                          child: Text(
                                            l10n.t(
                                              'appearance.studio.clear_action',
                                            ),
                                          ),
                                        ),
                                        LiquidGlassButton(
                                          material: LiquidGlassMaterial.tinted,
                                          size: LiquidGlassControlSize.sm,
                                          intensityOverride:
                                              themePreference.glassIntensity,
                                          onPressed: () {
                                            // 快捷在 standard 与 subtle 玻璃强度间切换，便于当场对比通透度。
                                            final next =
                                                themePreference
                                                        .glassIntensity ==
                                                    LiquidGlassIntensity
                                                        .standard
                                                ? LiquidGlassIntensity.subtle
                                                : LiquidGlassIntensity.standard;
                                            ref
                                                .read(themeProvider.notifier)
                                                .setGlassIntensity(next);
                                          },
                                          child: Text(
                                            l10n.t(
                                              'appearance.studio.tinted_action',
                                            ),
                                          ),
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 10),
                                    LiquidGlassSlideToConfirm(
                                      label: l10n.t(
                                        'appearance.studio.slide_label',
                                      ),
                                      successLabel: l10n.t(
                                        'appearance.studio.slide_success',
                                      ),
                                      intensityOverride:
                                          themePreference.glassIntensity,
                                      onConfirm: () => setState(
                                        () => _studioPulseCount++,
                                      ),
                                    ),
                                    const SizedBox(height: 12),
                                    LiquidGlassSurface(
                                      preset: LiquidGlassPreset.navDock,
                                      intensityOverride:
                                          themePreference.glassIntensity,
                                      borderRadius: BorderRadius.circular(
                                        AppRadius.pill,
                                      ),
                                      padding: const EdgeInsets.all(4),
                                      child: Row(
                                        children: [
                                          Expanded(
                                            child: LiquidGlassSurface(
                                              preset: LiquidGlassPreset
                                                  .pillIndicator,
                                              borderRadius:
                                                  BorderRadius.circular(
                                                    AppRadius.pill,
                                                  ),
                                              blurEnabled: false,
                                              padding:
                                                  const EdgeInsets.symmetric(
                                                    horizontal: 6,
                                                    vertical: 5,
                                                  ),
                                              child: Column(
                                                mainAxisSize: MainAxisSize.min,
                                                children: [
                                                  Icon(
                                                    Icons.home_rounded,
                                                    color: scheme.primary,
                                                    size: 14,
                                                  ),
                                                  const SizedBox(height: 1),
                                                  Text(
                                                    l10n.t('tab.home'),
                                                    maxLines: 1,
                                                    overflow:
                                                        TextOverflow.ellipsis,
                                                    style: theme
                                                        .textTheme
                                                        .labelSmall
                                                        ?.copyWith(
                                                          fontSize: 9.5,
                                                          height: 1.1,
                                                          fontWeight:
                                                              FontWeight.w600,
                                                          color: scheme.primary,
                                                        ),
                                                  ),
                                                ],
                                              ),
                                            ),
                                          ),
                                          for (final item in [
                                            (
                                              Icons.groups_outlined,
                                              l10n.t('group.title'),
                                            ),
                                            (
                                              Icons.notifications_none,
                                              l10n.t('tab.notifications'),
                                            ),
                                          ])
                                            Expanded(
                                              child: Padding(
                                                padding:
                                                    const EdgeInsets.symmetric(
                                                      horizontal: 4,
                                                      vertical: 5,
                                                    ),
                                                child: Column(
                                                  mainAxisSize:
                                                      MainAxisSize.min,
                                                  children: [
                                                    Icon(
                                                      item.$1,
                                                      color: scheme
                                                          .onSurfaceVariant,
                                                      size: 14,
                                                    ),
                                                    const SizedBox(height: 1),
                                                    Text(
                                                      item.$2,
                                                      maxLines: 1,
                                                      overflow:
                                                          TextOverflow.ellipsis,
                                                      style: theme
                                                          .textTheme
                                                          .labelSmall
                                                          ?.copyWith(
                                                            fontSize: 9.5,
                                                            height: 1.1,
                                                            color: scheme
                                                                .onSurfaceVariant,
                                                          ),
                                                    ),
                                                  ],
                                                ),
                                              ),
                                            ),
                                        ],
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              // 玻璃材质强度设置组。
              SettingsGroup(
                title: l10n.t('theme.glass'),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: _TonalSegmentedControl<LiquidGlassIntensity>(
                      selected: themePreference.glassIntensity,
                      onSelected: (intensity) => ref
                          .read(themeProvider.notifier)
                          .setGlassIntensity(intensity),
                      options: [
                        for (final intensity in LiquidGlassIntensity.values)
                          _TonalSegmentOption(
                            value: intensity,
                            label: l10n.t('theme.glass.${intensity.name}'),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
              SettingsGroup(
                title: l10n.t('theme.mode'),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: _TonalSegmentedControl<ThemeMode>(
                      selected: themePreference.mode,
                      onSelected: (mode) =>
                          ref.read(themeProvider.notifier).setMode(mode),
                      options: [
                        _TonalSegmentOption(
                          value: ThemeMode.system,
                          icon: Icons.brightness_auto,
                          label: l10n.t('settings.option.system'),
                        ),
                        _TonalSegmentOption(
                          value: ThemeMode.light,
                          icon: Icons.light_mode,
                          label: l10n.t('settings.option.light'),
                        ),
                        _TonalSegmentOption(
                          value: ThemeMode.dark,
                          icon: Icons.dark_mode,
                          label: l10n.t('settings.option.dark'),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              SettingsGroup(
                title: l10n.t('theme.color'),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: SizedBox(
                      width: double.infinity,
                      child: ThemeColorPicker(
                        selected: themePreference.seedColor,
                        onSelected: (color) => ref
                            .read(themeProvider.notifier)
                            .setSeedColor(color),
                      ),
                    ),
                  ),
                ],
              ),
              SettingsGroup(
                title: l10n.t('settings.appearance.font_size'),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        _TonalSegmentedControl<AppFontSize>(
                          selected: themePreference.fontSize,
                          onSelected: (size) => ref
                              .read(themeProvider.notifier)
                              .setFontSize(size),
                          options: [
                            _TonalSegmentOption(
                              value: AppFontSize.small,
                              label: l10n.t(
                                'settings.appearance.font_size.small',
                              ),
                            ),
                            _TonalSegmentOption(
                              value: AppFontSize.normal,
                              label: l10n.t(
                                'settings.appearance.font_size.normal',
                              ),
                            ),
                            _TonalSegmentOption(
                              value: AppFontSize.large,
                              label: l10n.t(
                                'settings.appearance.font_size.large',
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        Text(
                          l10n.t('settings.appearance.font_size_hint'),
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              // 应用语言设置组：`system` 对应传入 `null` 以恢复跟随系统语言。
              SettingsGroup(
                title: l10n.t('common.language'),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: _TonalSegmentedControl<String>(
                      selected: locale?.languageCode ?? 'system',
                      onSelected: (selected) {
                        ref
                            .read(localeProvider.notifier)
                            .set(
                              selected == 'system' ? null : Locale(selected),
                            );
                      },
                      options: [
                        _TonalSegmentOption(
                          value: 'system',
                          label: l10n.t('settings.option.system'),
                        ),
                        _TonalSegmentOption(
                          value: 'zh',
                          label: l10n.t('settings.option.zh'),
                        ),
                        _TonalSegmentOption(
                          value: 'en',
                          label: l10n.t('settings.option.en'),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              SettingsGroup(
                title: l10n.t('settings.appearance.compact'),
                children: [
                  SwitchListTile(
                    secondary: const Icon(
                      Icons.view_compact_outlined,
                      size: 20,
                    ),
                    title: Text(l10n.t('settings.appearance.compact_hint')),
                    value: themePreference.compactMode,
                    onChanged: (value) =>
                        ref.read(themeProvider.notifier).setCompactMode(value),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// `_TonalSegmentedControl` 的单个选项配置。
class _TonalSegmentOption<T> {
  const _TonalSegmentOption({
    required this.value,
    required this.label,
    this.icon,
  });

  final T value;
  final String label;
  final IconData? icon;
}

/// 胶囊形平滑分段选择器，遵循系统动态减弱设置（`AppMotion.resolve`）并声明选中语义。
class _TonalSegmentedControl<T> extends StatelessWidget {
  const _TonalSegmentedControl({
    required this.selected,
    required this.options,
    required this.onSelected,
  });

  /// 当前选中值。
  final T selected;

  /// 候选选项列表，均分整行宽度。
  final List<_TonalSegmentOption<T>> options;

  /// 点击某个选项后的变更回调。
  final ValueChanged<T> onSelected;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: social.surfaceSubtle,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: Row(
        children: [
          for (final option in options)
            Expanded(
              child: Semantics(
                button: true,
                selected: option.value == selected,
                child: AnimatedContainer(
                  duration: AppMotion.resolve(context, AppMotion.fast),
                  curve: AppMotion.glideCurve,
                  decoration: BoxDecoration(
                    color: option.value == selected
                        ? social.surfaceCard
                        : Colors.transparent,
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                  ),
                  child: Material(
                    type: MaterialType.transparency,
                    child: InkWell(
                      borderRadius: BorderRadius.circular(AppRadius.pill),
                      onTap: () => onSelected(option.value),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 9,
                        ),
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: [
                            if (option.icon != null) ...[
                              Icon(
                                option.icon,
                                size: 16,
                                color: option.value == selected
                                    ? scheme.onSurface
                                    : scheme.onSurfaceVariant,
                              ),
                              const SizedBox(width: 6),
                            ],
                            Flexible(
                              child: Text(
                                option.label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.labelLarge?.copyWith(
                                  fontWeight: option.value == selected
                                      ? FontWeight.w600
                                      : FontWeight.w500,
                                  color: option.value == selected
                                      ? scheme.onSurface
                                      : scheme.onSurfaceVariant,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
