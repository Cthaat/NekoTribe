part of 'appearance_screen.dart';

class _FontSizePreference extends ConsumerWidget {
  const _FontSizePreference();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return SettingsGroup(
      title: l10n.t('settings.appearance.font_size'),
      children: [
        Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _TonalSegmentedControl<AppFontSize>(
                selected: themePreference.fontSize,
                onSelected: (size) =>
                    ref.read(themeProvider.notifier).setFontSize(size),
                options: [
                  _TonalSegmentOption(
                    value: AppFontSize.small,
                    label: l10n.t('settings.appearance.font_size.small'),
                  ),
                  _TonalSegmentOption(
                    value: AppFontSize.normal,
                    label: l10n.t('settings.appearance.font_size.normal'),
                  ),
                  _TonalSegmentOption(
                    value: AppFontSize.large,
                    label: l10n.t('settings.appearance.font_size.large'),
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
    );
  }
}

class _LanguagePreference extends ConsumerWidget {
  const _LanguagePreference();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final locale = ref.watch(localeProvider);
    return SettingsGroup(
      title: l10n.t('common.language'),
      children: [
        Padding(
          padding: const EdgeInsets.all(16),
          child: _TonalSegmentedControl<String>(
            selected: locale?.languageCode ?? 'system',
            onSelected: (selected) {
              ref
                  .read(localeProvider.notifier)
                  .set(selected == 'system' ? null : Locale(selected));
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
    );
  }
}

class _CompactPreference extends ConsumerWidget {
  const _CompactPreference();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    return SettingsGroup(
      title: l10n.t('settings.appearance.compact'),
      children: [
        SwitchListTile(
          secondary: const Icon(Icons.view_compact_outlined, size: 20),
          title: Text(l10n.t('settings.appearance.compact_hint')),
          value: themePreference.compactMode,
          onChanged: (value) =>
              ref.read(themeProvider.notifier).setCompactMode(value),
        ),
      ],
    );
  }
}
