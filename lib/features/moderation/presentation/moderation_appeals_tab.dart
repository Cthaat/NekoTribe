part of 'moderation_screen.dart';

class _AppealsTab extends ConsumerStatefulWidget {
  const _AppealsTab();

  @override
  ConsumerState<_AppealsTab> createState() => _AppealsTabState();
}

class _AppealsTabState extends _AppealsController {
  static const _statuses = ['all', 'pending', 'approved', 'rejected'];

  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) _expire();
    });
    ref.listen(moderationApiProvider, (_, api) {
      if (!identical(_api, api)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: DropdownButton<String>(
              value: _status,
              items: [
                for (final status in _statuses)
                  DropdownMenuItem(
                    value: status,
                    child: Text(l10n.t('moderation.appeals.status.$status')),
                  ),
              ],
              onChanged: _loading || _deciding
                  ? null
                  : (status) {
                      if (!_current || status == null || status == _status) {
                        return;
                      }
                      setState(() => _status = status);
                      _load();
                    },
            ),
          ),
        ),
        Expanded(child: _results(l10n)),
      ],
    );
  }

  Widget _results(AppLocalizations l10n) {
    if (_loading && _items.isEmpty) return const LoadingView();
    if (_error != null) return ErrorView(error: _error!, onRetry: _load);
    if (_items.isEmpty) {
      return EmptyView(message: l10n.t('moderation.appeals.empty'));
    }
    final theme = Theme.of(context);
    return RefreshIndicator(
      onRefresh: _deciding ? () async {} : _load,
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          for (final appeal in _items)
            Card(
              key: ValueKey(appeal.appealId),
              margin: const EdgeInsets.only(bottom: 12),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        AppAvatar(url: appeal.user.avatarUrl, size: 32),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            '@${appeal.user.username} · #${appeal.statementId}',
                            style: theme.textTheme.titleSmall,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      l10n.t(
                        'moderation.appeals.status.${appeal.appealStatus}',
                      ),
                      style: theme.textTheme.labelMedium,
                    ),
                    const SizedBox(height: 8),
                    Text(appeal.appealMessage),
                    if (appeal.adminResponse.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Text(
                          appeal.adminResponse,
                          style: theme.textTheme.bodySmall,
                        ),
                      ),
                    if (appeal.appealStatus == 'pending')
                      Wrap(
                        spacing: 8,
                        children: [
                          OutlinedButton(
                            onPressed: _deciding || _loading
                                ? null
                                : () => _decide(appeal, 'rejected'),
                            child: Text(l10n.t('moderation.appeals.reject')),
                          ),
                          FilledButton(
                            onPressed: _deciding || _loading
                                ? null
                                : () => _decide(appeal, 'approved'),
                            child: Text(l10n.t('moderation.appeals.approve')),
                          ),
                        ],
                      ),
                  ],
                ),
              ),
            ),
          if (_hasNext)
            Center(
              child: OutlinedButton(
                onPressed: _loading || _deciding
                    ? null
                    : () => _load(more: true),
                child: Text(
                  l10n.t(
                    _loading
                        ? 'common.loading'
                        : 'moderation.appeals.load_more',
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
