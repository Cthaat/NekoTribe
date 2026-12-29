part of 'moderation_screen.dart';

class _ReportsTab extends ConsumerStatefulWidget {
  const _ReportsTab();

  @override
  ConsumerState<_ReportsTab> createState() => _ReportsTabState();
}

class _ReportsTabState extends _ReportsController {
  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.Md().add_Hm().format(dt.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final emptyMessage = _status == 'resolved'
        ? l10n.t('moderation.reports.empty_resolved')
        : l10n.t('moderation.reports.empty');
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.all(12),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 320),
            child: LiquidGlassSegmentedControl<String>(
              height: 38,
              selected: _status,
              options: [
                ('pending', l10n.t('moderation.reports.filter.open')),
                ('resolved', l10n.t('moderation.reports.filter.resolved')),
              ],
              onSelect: (next) {
                if (next == _status) return;
                setState(() => _status = next);
                _load();
              },
            ),
          ),
        ),
        Expanded(
          child: DirectionalTabSwitcher(
            index: _status == 'resolved' ? 1 : 0,
            child: KeyedSubtree(
              key: ValueKey<String>(_status),
              child: _loading
                  ? const LoadingView()
                  : _error != null
                  ? ErrorView(error: _error!, onRetry: _load)
                  : _items.isEmpty
                  ? EmptyView(message: emptyMessage)
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView.builder(
                        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                        itemCount: _items.length + (_hasNext ? 1 : 0),
                        itemBuilder: (_, i) {
                          if (i >= _items.length) {
                            if (!_loadingMore) {
                              WidgetsBinding.instance.addPostFrameCallback((_) {
                                _loadMore();
                              });
                            }
                            return const Padding(
                              padding: EdgeInsets.symmetric(vertical: 16),
                              child: Center(
                                child: SizedBox.square(
                                  dimension: 24,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                ),
                              ),
                            );
                          }
                          final r = _items[i];
                          final isResolved = _status == 'resolved';
                          return Padding(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: Container(
                              padding: const EdgeInsets.all(14),
                              decoration: BoxDecoration(
                                color: theme.cardTheme.color,
                                borderRadius: BorderRadius.circular(14),
                                border: Border.all(color: theme.dividerColor),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Container(
                                        padding: const EdgeInsets.all(6),
                                        decoration: BoxDecoration(
                                          color: theme.colorScheme.error
                                              .withValues(alpha: 0.1),
                                          borderRadius: BorderRadius.circular(
                                            8,
                                          ),
                                        ),
                                        child: Icon(
                                          Icons.report_outlined,
                                          size: 16,
                                          color: theme.colorScheme.error,
                                        ),
                                      ),
                                      const SizedBox(width: 10),
                                      Expanded(
                                        child: Text(
                                          '${r.targetType} #${r.targetId}',
                                          style: theme.textTheme.titleSmall
                                              ?.copyWith(
                                                fontWeight: FontWeight.w700,
                                              ),
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                        ),
                                      ),
                                      Container(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 8,
                                          vertical: 3,
                                        ),
                                        decoration: BoxDecoration(
                                          color: theme.colorScheme.error
                                              .withValues(alpha: 0.1),
                                          borderRadius: BorderRadius.circular(
                                            999,
                                          ),
                                        ),
                                        child: Text(
                                          _moderationReasonLabel(
                                            l10n,
                                            r.reason,
                                          ),
                                          style: theme.textTheme.labelSmall
                                              ?.copyWith(
                                                color: theme.colorScheme.error,
                                                fontWeight: FontWeight.w600,
                                              ),
                                        ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 8),
                                  Text(
                                    r.description,
                                    style: theme.textTheme.bodyMedium,
                                    maxLines: 3,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                  const SizedBox(height: 8),
                                  Row(
                                    children: [
                                      Icon(
                                        Icons.schedule,
                                        size: 12,
                                        color:
                                            theme.colorScheme.onSurfaceVariant,
                                      ),
                                      const SizedBox(width: 4),
                                      Text(
                                        _formatDate(r.createdAt),
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant,
                                            ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 8),
                                  Wrap(
                                    spacing: 8,
                                    runSpacing: 8,
                                    alignment: WrapAlignment.end,
                                    children: [
                                      ModerationAdviceButton(
                                        kind: r.targetType,
                                        targetId: r.targetId,
                                      ),
                                      if (isResolved)
                                        OutlinedButton(
                                          key: Key(
                                            'moderation-report-reopen-${r.reportId}',
                                          ),
                                          onPressed: () =>
                                              _resolve(r, 'pending'),
                                          child: Text(
                                            l10n.t('moderation.reports.reopen'),
                                          ),
                                        )
                                      else ...[
                                        TextButton(
                                          onPressed: () =>
                                              _resolve(r, 'dismissed'),
                                          child: Text(
                                            l10n.t(
                                              'moderation.reports.dismiss',
                                            ),
                                          ),
                                        ),
                                        FilledButton(
                                          onPressed: () =>
                                              _resolve(r, 'resolved'),
                                          child: Text(
                                            l10n.t(
                                              'moderation.reports.resolve',
                                            ),
                                          ),
                                        ),
                                      ],
                                    ],
                                  ),
                                ],
                              ),
                            ),
                          );
                        },
                      ),
                    ),
            ),
          ),
        ),
      ],
    );
  }
}
