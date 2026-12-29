part of 'appearance_screen.dart';

class _GlassPreference extends ConsumerWidget {
  const _GlassPreference();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    return SettingsGroup(
      title: l10n.t('theme.glass'),
      children: [
        Padding(
          padding: const EdgeInsets.all(16),
          child: _TonalSegmentedControl<LiquidGlassIntensity>(
            selected: themePreference.glassIntensity,
            onSelected: (intensity) =>
                ref.read(themeProvider.notifier).setGlassIntensity(intensity),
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
    );
  }
}

class _ThemeModePreference extends ConsumerWidget {
  const _ThemeModePreference();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    return SettingsGroup(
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
              final targetIsDark =
                  mode == ThemeMode.dark ||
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
    );
  }
}

class _ThemeColorPreference extends ConsumerWidget {
  const _ThemeColorPreference();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    return SettingsGroup(
      title: l10n.t('theme.color'),
      children: [
        Padding(
          padding: const EdgeInsets.all(16),
          child: SizedBox(
            width: double.infinity,
            child: ThemeColorPicker(
              selected: themePreference.seedColor,
              onSelected: (color) =>
                  ref.read(themeProvider.notifier).setSeedColor(color),
            ),
          ),
        ),
      ],
    );
  }
}
