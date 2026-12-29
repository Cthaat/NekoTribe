part of 'appearance_screen.dart';

class _AppearancePreview extends ConsumerWidget {
  const _AppearancePreview({
    required this.tab,
    required this.pulses,
    required this.onSelect,
    required this.onPulse,
  });
  final String tab;
  final int pulses;
  final ValueChanged<String> onSelect;
  final VoidCallback onPulse;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themePreference = ref.watch(themeProvider);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return SurfaceCard(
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
                    borderRadius: BorderRadius.circular(AppRadius.inner),
                  ),
                ),
                child: Stack(
                  children: [
                    Padding(
                      padding: const EdgeInsets.all(14),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.stretch,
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
                                                CrossAxisAlignment.start,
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
                                                          TextOverflow.ellipsis,
                                                      style: theme
                                                          .textTheme
                                                          .labelLarge
                                                          ?.copyWith(
                                                            fontWeight:
                                                                FontWeight.w600,
                                                          ),
                                                    ),
                                                  ),
                                                  if (pulses > 0)
                                                    Padding(
                                                      padding:
                                                          const EdgeInsets.only(
                                                            left: 6,
                                                          ),
                                                      child: Text(
                                                        '+$pulses',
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
                                              const SizedBox(height: 4),
                                              Text(
                                                l10n.t(
                                                  'appearance.preview_sample_msg',
                                                ),
                                                style: theme.textTheme.bodySmall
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
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 10,
                                        vertical: 8,
                                      ),
                                      decoration: ShapeDecoration(
                                        color: social.surfaceSubtle.withValues(
                                          alpha: 0.72,
                                        ),
                                        shape: RoundedSuperellipseBorder(
                                          borderRadius: BorderRadius.circular(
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
                                                tab == 'optics'
                                                    ? 'appearance.studio.tab_optics'
                                                    : 'appearance.studio.tab_physics',
                                              ),
                                              style: theme.textTheme.labelSmall
                                                  ?.copyWith(
                                                    color:
                                                        scheme.onSurfaceVariant,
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
                                  label: l10n.t('appearance.studio.badge'),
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
                                l10n.t('appearance.studio.tab_optics'),
                              ),
                              (
                                'physics',
                                l10n.t('appearance.studio.tab_physics'),
                              ),
                            ],
                            selected: tab,
                            height: 36,
                            onSelect: onSelect,
                          ),
                          const SizedBox(height: 10),
                          Wrap(
                            spacing: 8,
                            runSpacing: 8,
                            children: [
                              _PreviewButton(
                                material: LiquidGlassMaterial.clear,
                                size: LiquidGlassControlSize.sm,
                                intensityOverride:
                                    themePreference.glassIntensity,
                                onPressed: onPulse,
                                child: Text(
                                  l10n.t('appearance.studio.clear_action'),
                                ),
                              ),
                              _PreviewButton(
                                material: LiquidGlassMaterial.tinted,
                                size: LiquidGlassControlSize.sm,
                                intensityOverride:
                                    themePreference.glassIntensity,
                                onPressed: () {
                                  final next =
                                      themePreference.glassIntensity ==
                                          LiquidGlassIntensity.standard
                                      ? LiquidGlassIntensity.subtle
                                      : LiquidGlassIntensity.standard;
                                  ref
                                      .read(themeProvider.notifier)
                                      .setGlassIntensity(next);
                                },
                                child: Text(
                                  l10n.t('appearance.studio.tinted_action'),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 10),
                          LiquidGlassSlideToConfirm(
                            label: l10n.t('appearance.studio.slide_label'),
                            successLabel: l10n.t(
                              'appearance.studio.slide_success',
                            ),
                            intensityOverride: themePreference.glassIntensity,
                            onConfirm: onPulse,
                          ),
                          const SizedBox(height: 12),
                          LiquidGlassSurface(
                            preset: LiquidGlassPreset.navDock,
                            intensityOverride: themePreference.glassIntensity,
                            borderRadius: BorderRadius.circular(AppRadius.pill),
                            padding: const EdgeInsets.all(4),
                            child: Row(
                              children: [
                                Expanded(
                                  child: LiquidGlassSurface(
                                    preset: LiquidGlassPreset.pillIndicator,
                                    borderRadius: BorderRadius.circular(
                                      AppRadius.pill,
                                    ),
                                    blurEnabled: false,
                                    padding: const EdgeInsets.symmetric(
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
                                          overflow: TextOverflow.ellipsis,
                                          style: theme.textTheme.labelSmall
                                              ?.copyWith(
                                                fontSize: 9.5,
                                                height: 1.1,
                                                fontWeight: FontWeight.w600,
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
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 4,
                                        vertical: 5,
                                      ),
                                      child: Column(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          Icon(
                                            item.$1,
                                            color: scheme.onSurfaceVariant,
                                            size: 14,
                                          ),
                                          const SizedBox(height: 1),
                                          Text(
                                            item.$2,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: theme.textTheme.labelSmall
                                                ?.copyWith(
                                                  fontSize: 9.5,
                                                  height: 1.1,
                                                  color:
                                                      scheme.onSurfaceVariant,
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
    );
  }
}

// With reduced motion, keep the same glass and hit area without creating
// the shared press effect, which otherwise first creates its ticker in dispose.
class _PreviewButton extends StatelessWidget {
  const _PreviewButton({
    required this.material,
    required this.size,
    required this.intensityOverride,
    required this.onPressed,
    required this.child,
  });

  final LiquidGlassMaterial material;
  final LiquidGlassControlSize size;
  final LiquidGlassIntensity intensityOverride;
  final VoidCallback onPressed;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (!AppMotion.reduced(context)) {
      return LiquidGlassButton(
        material: material,
        size: size,
        intensityOverride: intensityOverride,
        onPressed: onPressed,
        child: child,
      );
    }
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final tinted = material == LiquidGlassMaterial.tinted;
    final radius = BorderRadius.circular(AppRadius.pill);
    return Semantics(
      button: true,
      enabled: true,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onPressed,
        child: LiquidGlassSurface(
          preset: LiquidGlassPreset.floatingIsland,
          intensityOverride: intensityOverride,
          borderRadius: radius,
          child: Container(
            constraints: BoxConstraints(minHeight: size.height),
            padding: EdgeInsets.symmetric(horizontal: size.horizontalPadding),
            decoration: tinted
                ? BoxDecoration(
                    borderRadius: radius,
                    color: scheme.primary.withValues(
                      alpha: scheme.brightness == Brightness.dark ? 0.84 : 0.90,
                    ),
                  )
                : null,
            child: Center(
              widthFactor: 1,
              child: DefaultTextStyle.merge(
                style: (theme.textTheme.labelLarge ?? const TextStyle())
                    .copyWith(
                      fontSize: size.fontSize,
                      fontWeight: FontWeight.w600,
                      color: tinted ? scheme.onPrimary : scheme.onSurface,
                    ),
                child: child,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
