part of 'moderation_screen.dart';

class _UsersTab extends ConsumerStatefulWidget {
  const _UsersTab();

  @override
  ConsumerState<_UsersTab> createState() => _UsersTabState();
}

class _UsersTabState extends _UsersController {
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
    final theme = Theme.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            children: [
              TextField(
                controller: _keywordController,
                decoration: InputDecoration(
                  hintText: l10n.t('moderation.users.search'),
                  prefixIcon: const Icon(Icons.search),
                  isDense: true,
                ),
                onSubmitted: (_) => _load(),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 12,
                children: [
                  DropdownButton<String>(
                    key: const Key('moderation-users-status'),
                    value: _status,
                    items: [
                      DropdownMenuItem(
                        value: 'all',
                        child: Text(l10n.t('common.all')),
                      ),
                      for (final status in [
                        'active',
                        'suspended',
                        'disabled',
                        'pending',
                      ])
                        DropdownMenuItem(
                          value: status,
                          child: Text(l10n.t('moderation.users.$status')),
                        ),
                    ],
                    onChanged: (value) {
                      if (value == null || value == _status) return;
                      setState(() => _status = value);
                      _load();
                    },
                  ),
                  DropdownButton<String>(
                    key: const Key('moderation-users-sort'),
                    value: _sort,
                    items: [
                      for (final sort in ['newest', 'oldest', 'reports'])
                        DropdownMenuItem(
                          value: sort,
                          child: Text(l10n.t('moderation.users.sort.$sort')),
                        ),
                    ],
                    onChanged: (value) {
                      if (value == null || value == _sort) return;
                      setState(() => _sort = value);
                      _load();
                    },
                  ),
                ],
              ),
            ],
          ),
        ),
        Expanded(
          child: _loading
              ? const LoadingView()
              : _error != null
              ? ErrorView(error: _error!, onRetry: _load)
              : _items.isEmpty
              ? EmptyView(message: l10n.t('moderation.users.empty'))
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
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          ),
                        );
                      }
                      final user = _items[i];
                      final restriction = user.activeRestriction ?? 'none';
                      final restricted =
                          restriction == 'ban' || restriction == 'mute';
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: InkWell(
                          onTap: () => context.push('/users/${user.userId}'),
                          borderRadius: BorderRadius.circular(14),
                          child: Container(
                            padding: const EdgeInsets.all(12),
                            decoration: BoxDecoration(
                              color: theme.cardTheme.color,
                              borderRadius: BorderRadius.circular(14),
                              border: Border.all(
                                color: restricted
                                    ? theme.colorScheme.error.withValues(
                                        alpha: 0.4,
                                      )
                                    : theme.dividerColor,
                              ),
                            ),
                            child: Row(
                              children: [
                                AppAvatar(url: user.avatarUrl, size: 44),
                                const SizedBox(width: 12),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        user.displayName.isEmpty
                                            ? '@${user.username}'
                                            : user.displayName,
                                        style: theme.textTheme.titleSmall
                                            ?.copyWith(
                                              fontWeight: FontWeight.w700,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      Text(
                                        '@${user.username} · ${user.status}',
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      const SizedBox(height: 4),
                                      Wrap(
                                        spacing: 6,
                                        runSpacing: 4,
                                        children: [
                                          Container(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                              vertical: 2,
                                            ),
                                            decoration: BoxDecoration(
                                              color: theme.colorScheme.error
                                                  .withValues(alpha: 0.1),
                                              borderRadius:
                                                  BorderRadius.circular(999),
                                            ),
                                            child: Text(
                                              '${l10n.t('moderation.users.reports')} ${user.reportCount}',
                                              style: theme.textTheme.labelSmall
                                                  ?.copyWith(
                                                    color:
                                                        theme.colorScheme.error,
                                                  ),
                                            ),
                                          ),
                                          if (restriction != 'none')
                                            Container(
                                              padding:
                                                  const EdgeInsets.symmetric(
                                                    horizontal: 8,
                                                    vertical: 2,
                                                  ),
                                              decoration: BoxDecoration(
                                                color: theme
                                                    .colorScheme
                                                    .tertiary
                                                    .withValues(alpha: 0.1),
                                                borderRadius:
                                                    BorderRadius.circular(999),
                                              ),
                                              child: Text(
                                                _actionLabel(l10n, restriction),
                                                style: theme
                                                    .textTheme
                                                    .labelSmall
                                                    ?.copyWith(
                                                      color: theme
                                                          .colorScheme
                                                          .tertiary,
                                                    ),
                                              ),
                                            ),
                                        ],
                                      ),
                                    ],
                                  ),
                                ),
                                PopupMenuButton<String>(
                                  key: Key(
                                    'moderation-user-actions-${user.userId}',
                                  ),
                                  onSelected: (action) =>
                                      _moderateUser(user, action),
                                  itemBuilder: (_) => [
                                    PopupMenuItem(
                                      value: 'note',
                                      child: Text(
                                        l10n.t('moderation.users.add_note'),
                                      ),
                                    ),
                                    if (user.activeRestriction != 'ban')
                                      PopupMenuItem(
                                        value: 'ban',
                                        child: Text(
                                          l10n.t('moderation.users.ban'),
                                        ),
                                      ),
                                    if (user.activeRestriction == 'ban')
                                      PopupMenuItem(
                                        value: 'unban',
                                        child: Text(
                                          l10n.t('moderation.users.unban'),
                                        ),
                                      ),
                                    if (user.activeRestriction != 'mute')
                                      PopupMenuItem(
                                        value: 'mute',
                                        child: Text(
                                          l10n.t('moderation.users.mute'),
                                        ),
                                      ),
                                    if (user.activeRestriction == 'mute')
                                      PopupMenuItem(
                                        value: 'unmute',
                                        child: Text(
                                          l10n.t('moderation.users.unmute'),
                                        ),
                                      ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
        ),
      ],
    );
  }
}

String _actionLabel(AppLocalizations l10n, String action) {
  return switch (action) {
    'note' => l10n.t('moderation.users.add_note'),
    'ban' => l10n.t('moderation.users.ban'),
    'unban' => l10n.t('moderation.users.unban'),
    'mute' => l10n.t('moderation.users.mute'),
    'unmute' => l10n.t('moderation.users.unmute'),
    _ => action,
  };
}
