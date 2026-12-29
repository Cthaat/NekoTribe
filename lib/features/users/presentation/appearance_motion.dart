part of 'appearance_screen.dart';

class _MotionFeelPreference extends ConsumerWidget {
  const _MotionFeelPreference({
    required this.previewTab,
    required this.onPreviewChanged,
  });
  final String previewTab;
  final ValueChanged<String> onPreviewChanged;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return SettingsGroup(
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
                        title: l10n.t('appearance.motion_feel.${feel.name}'),
                        tag: l10n.t('appearance.motion_feel.${feel.name}_tag'),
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
                      value: previewTab,
                      onChanged: onPreviewChanged,
                      options: [
                        SpringSegmentOption(
                          value: 'one',
                          label: l10n.t('appearance.motion_feel.sample_1'),
                        ),
                        SpringSegmentOption(
                          value: 'two',
                          label: l10n.t('appearance.motion_feel.sample_2'),
                        ),
                        SpringSegmentOption(
                          value: 'three',
                          label: l10n.t('appearance.motion_feel.sample_3'),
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
