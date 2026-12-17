import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/spring_pro_widgets.dart';
import '../../../shared/motion/theme_reveal.dart';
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

class AppearanceScreen extends ConsumerStatefulWidget {
  const AppearanceScreen({super.key});

  @override
  ConsumerState<AppearanceScreen> createState() => _AppearanceScreenState();
}

class _AppearanceScreenState extends ConsumerState<AppearanceScreen> {
  String _studioTab = 'optics';
  int _studioPulseCount = 0;
  String _motionPreviewTab = 'one';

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
              kToolbarHeight + MediaQuery.paddingOf(context).top + 12,
              16,
              96,
            ),
            children: [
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
                        borderRadius: BorderRadius.circular(AppRadius.inner),
                        child: Container(
                          decoration: ShapeDecoration(
                            color: social.surfaceSubtle,
                            shape: RoundedSuperellipseBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.inner,
                              ),
                            ),
                          ),
                          child: Stack(
                            children: [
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
                      onSelectedWithOrigin: (mode, origin) {
                        void switchMode() {
                          ref.read(themeProvider.notifier).setMode(mode);
                        }

                        final scope = ThemeRevealScope.maybeOf(context);
                        final targetIsDark = mode == ThemeMode.dark ||
                            (mode == ThemeMode.system &&
                                MediaQuery.platformBrightnessOf(context) ==
                                    Brightness.dark);
                        if (scope != null) {
                          scope.reveal(
                            origin,
                            switchMode,
                            shrink: targetIsDark,
                            forceAnimate: true,
                            reducedMotion: AppMotion.reduced(context),
                          );
                        } else {
                          switchMode();
                        }
                      },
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
              SettingsGroup(
                title: l10n.t('appearance.motion_feel.title'),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          l10n.t('appearance.motion_feel.desc'),
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                        const SizedBox(height: 12),
                        LayoutBuilder(
                          builder: (context, constraints) {
                            final wide = constraints.maxWidth >= 680;
                            final cards = [
                              for (final feel in MotionFeel.values)
                                _MotionFeelOptionCard(
                                  feel: feel,
                                  selected: themePreference.motionFeel == feel,
                                  title: l10n.t(
                                    'appearance.motion_feel.${feel.name}',
                                  ),
                                  tag: l10n.t(
                                    'appearance.motion_feel.${feel.name}_tag',
                                  ),
                                  description: l10n.t(
                                    'appearance.motion_feel.${feel.name}_desc',
                                  ),
                                  onTap: () => ref
                                      .read(themeProvider.notifier)
                                      .setMotionFeel(feel),
                                ),
                            ];
                            if (wide) {
                              return Row(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  for (var i = 0; i < cards.length; i++) ...[
                                    if (i > 0) const SizedBox(width: 10),
                                    Expanded(child: cards[i]),
                                  ],
                                ],
                              );
                            }
                            return Column(
                              children: [
                                for (var i = 0; i < cards.length; i++) ...[
                                  if (i > 0) const SizedBox(height: 8),
                                  cards[i],
                                ],
                              ],
                            );
                          },
                        ),
                        const SizedBox(height: 12),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 10,
                          ),
                          decoration: BoxDecoration(
                            color: scheme.surface,
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: scheme.outlineVariant),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                l10n.t('appearance.motion_feel.try_hint'),
                                style: theme.textTheme.bodySmall?.copyWith(
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                              const SizedBox(height: 10),
                              SpringSegmentedControl<String>(
                                value: _motionPreviewTab,
                                onChanged: (v) =>
                                    setState(() => _motionPreviewTab = v),
                                options: [
                                  SpringSegmentOption(
                                    value: 'one',
                                    label: l10n.t(
                                      'appearance.motion_feel.sample_1',
                                    ),
                                  ),
                                  SpringSegmentOption(
                                    value: 'two',
                                    label: l10n.t(
                                      'appearance.motion_feel.sample_2',
                                    ),
                                  ),
                                  SpringSegmentOption(
                                    value: 'three',
                                    label: l10n.t(
                                      'appearance.motion_feel.sample_3',
                                    ),
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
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

class _MotionFeelOptionCard extends StatelessWidget {
  const _MotionFeelOptionCard({
    required this.feel,
    required this.selected,
    required this.title,
    required this.tag,
    required this.description,
    required this.onTap,
  });

  final MotionFeel feel;
  final bool selected;
  final String title;
  final String tag;
  final String description;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Semantics(
      button: true,
      selected: selected,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(10),
        child: AnimatedContainer(
          duration: AppMotion.fastOf(context),
          curve: AppMotion.curveOf(context),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: selected
                ? scheme.onSurface.withValues(alpha: 0.045)
                : scheme.surface,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: selected ? scheme.onSurface : scheme.outlineVariant,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Wrap(
                spacing: 6,
                runSpacing: 2,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    title,
                    style: TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w600,
                      color: scheme.onSurface,
                    ),
                  ),
                  Text(
                    tag,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 5),
              Text(
                description,
                style: TextStyle(
                  fontSize: 12,
                  height: 1.45,
                  color: scheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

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

class _TonalSegmentedControl<T> extends StatelessWidget {
  const _TonalSegmentedControl({
    required this.selected,
    required this.options,
    required this.onSelected,
    this.onSelectedWithOrigin,
  });

  final T selected;
  final List<_TonalSegmentOption<T>> options;
  final ValueChanged<T> onSelected;
  final void Function(T value, Offset globalOrigin)? onSelectedWithOrigin;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final selectedIndex = options.indexWhere((o) => o.value == selected);
    final activeIndex = selectedIndex < 0 ? 0 : selectedIndex;
    final dur = AppMotion.baseOf(context);
    final curve = AppMotion.curveOf(context);

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: social.surfaceSubtle,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final count = options.isEmpty ? 1 : options.length;
          final slotWidth = constraints.maxWidth / count;
          return Stack(
            children: [
              Positioned.fill(
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: TweenAnimationBuilder<double>(
                    tween: Tween<double>(end: activeIndex * slotWidth),
                    duration: dur,
                    curve: curve,
                    builder: (context, offsetX, child) => Transform.translate(
                      offset: Offset(offsetX, 0),
                      child: child,
                    ),
                    child: Container(
                      width: slotWidth,
                      decoration: BoxDecoration(
                        color: social.surfaceCard,
                        borderRadius: BorderRadius.circular(AppRadius.pill),
                      ),
                    ),
                  ),
                ),
              ),
              Row(
                children: [
                  for (final option in options)
                    Expanded(
                      child: Semantics(
                        button: true,
                        selected: option.value == selected,
                        child: Material(
                          type: MaterialType.transparency,
                          child: Builder(
                            builder: (itemContext) => InkWell(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              onTap: () {
                                final handler = onSelectedWithOrigin;
                                if (handler != null) {
                                  final box =
                                      itemContext.findRenderObject()
                                          as RenderBox?;
                                  final origin = box != null && box.hasSize
                                      ? box.localToGlobal(
                                          box.size.center(Offset.zero),
                                        )
                                      : Offset.zero;
                                  handler(option.value, origin);
                                } else {
                                  onSelected(option.value);
                                }
                              },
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
                                        style: theme.textTheme.labelLarge
                                            ?.copyWith(
                                              fontWeight:
                                                  option.value == selected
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
            ],
          );
        },
      ),
    );
  }
}
