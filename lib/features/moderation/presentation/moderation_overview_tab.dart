part of 'moderation_screen.dart';

class _OverviewTab extends StatelessWidget {
  const _OverviewTab({
    required this.stats,
    required this.loading,
    required this.error,
    required this.onRetry,
    required this.onOpenTab,
  });

  final V2ModerationStats? stats;
  final bool loading;
  final Object? error;
  final VoidCallback onRetry;
  final ValueChanged<int> onOpenTab;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    if (loading) return const LoadingView();
    if (error != null) return ErrorView(error: error!, onRetry: onRetry);
    if (stats == null) {
      return EmptyView(message: l10n.t('moderation.stats.empty'));
    }
    return RefreshIndicator(
      onRefresh: () async => onRetry(),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final columns = constraints.maxWidth >= 720 ? 4 : 2;
          return ListView(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
            children: [
              GridView(
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: columns,
                  mainAxisSpacing: 10,
                  crossAxisSpacing: 10,
                  mainAxisExtent: 76,
                ),
                children: [
                  _StatCard(
                    icon: Icons.hourglass_top_outlined,
                    label: l10n.t('moderation.stats.pending'),
                    value: '${stats!.pending}',
                    color: const Color(0xFFE3A857),
                  ),
                  _StatCard(
                    icon: Icons.check_circle_outline,
                    label: l10n.t('moderation.stats.approved'),
                    value: '${stats!.approved}',
                    color: const Color(0xFF34A853),
                  ),
                  _StatCard(
                    icon: Icons.cancel_outlined,
                    label: l10n.t('moderation.stats.rejected'),
                    value: '${stats!.rejected}',
                    color: const Color(0xFFE0245E),
                  ),
                  _StatCard(
                    icon: Icons.flag_outlined,
                    label: l10n.t('moderation.stats.flagged'),
                    value: '${stats!.flagged}',
                    color: const Color(0xFFE94E77),
                  ),
                  _StatCard(
                    icon: Icons.task_alt,
                    label: l10n.t('moderation.stats.today_processed'),
                    value: '${stats!.todayProcessed}',
                  ),
                  _StatCard(
                    icon: Icons.report_problem_outlined,
                    label: l10n.t('moderation.stats.open_reports'),
                    value: '${stats!.openReports}',
                  ),
                  _StatCard(
                    icon: Icons.timer_outlined,
                    label: l10n.t('moderation.stats.avg_minutes'),
                    value: stats!.avgProcessMinutes.toStringAsFixed(1),
                  ),
                  _StatCard(
                    icon: Icons.gavel_outlined,
                    label: l10n.t('moderation.stats.appeal_success'),
                    value:
                        '${(stats!.appealSuccessRate * 100).toStringAsFixed(1)}%',
                  ),
                ],
              ),
              const SizedBox(height: 12),
              SurfaceCard(
                radius: AppRadius.card,
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      l10n.t('moderation.tabs.content'),
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      '${l10n.t('moderation.stats.pending')}: ${stats!.pending} · '
                      '${l10n.t('moderation.stats.flagged')}: ${stats!.flagged} · '
                      '${l10n.t('moderation.stats.open_reports')}: ${stats!.openReports}',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                    const SizedBox(height: 12),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        FilledButton.tonal(
                          onPressed: () => onOpenTab(1),
                          style: FilledButton.styleFrom(
                            backgroundColor: social.primarySoft,
                            foregroundColor: scheme.primary,
                            shape: const StadiumBorder(),
                          ),
                          child: Text(l10n.t('moderation.tabs.content')),
                        ),
                        FilledButton.tonal(
                          onPressed: () => onOpenTab(2),
                          style: FilledButton.styleFrom(
                            backgroundColor: social.surfaceSubtle,
                            foregroundColor: scheme.onSurface,
                            shape: const StadiumBorder(),
                          ),
                          child: Text(l10n.t('moderation.tabs.reports')),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          );
        },
      ),
    );
  }
}

class _StatCard extends StatelessWidget {
  const _StatCard({
    required this.icon,
    required this.label,
    required this.value,
    this.color,
  });
  final IconData icon;
  final String label;
  final String value;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tint = color ?? theme.colorScheme.primary;
    return SurfaceCard(
      radius: AppRadius.card,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(5),
                decoration: BoxDecoration(
                  color: tint.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Icon(icon, size: 14, color: tint),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          const Spacer(),
          Text(
            value,
            style: theme.textTheme.titleLarge?.copyWith(
              fontWeight: FontWeight.w600,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ],
      ),
    );
  }
}
