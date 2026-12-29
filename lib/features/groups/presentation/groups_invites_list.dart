part of 'groups_screen.dart';

class _InvitesList extends ConsumerStatefulWidget {
  const _InvitesList({super.key, required this.onAccepted, this.inviteId});

  final VoidCallback onAccepted;
  final int? inviteId;

  @override
  ConsumerState<_InvitesList> createState() => _InvitesListState();
}

class _InvitesListState extends ConsumerState<_InvitesList>
    with AutomaticKeepAliveClientMixin {
  List<V2GroupInvite> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  int _loadVersion = 0;
  bool _responding = false;
  bool _expired = false;
  late final VoidCallback _stopInviteSessionListener;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopInviteSessionListener = store.listenSessionChanges(_expire);
    _load();
  }

  @override
  void dispose() {
    _stopInviteSessionListener();
    super.dispose();
  }

  void _expire() {
    if (!mounted || _expired) return;
    _loadVersion++;
    setState(() {
      _expired = true;
      _items = [];
      _hasNext = false;
      _responding = false;
    });
  }

  Future<void> _load() async {
    if (!mounted || _expired) return;
    final version = ++_loadVersion;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
    });
    try {
      final id = widget.inviteId;
      final page = await ref
          .read(groupsApiProvider)
          .myInvites(page: 1, inviteId: id);
      if (!mounted || version != _loadVersion) return;
      setState(() {
        _items = id == null
            ? page.items
            : page.items.where((item) => item.inviteId == id).toList();
        _page = 1;
        _hasNext = id == null && page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted || version != _loadVersion) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  Future<void> _loadMore() async {
    if (!mounted ||
        _expired ||
        _responding ||
        _loadingMore ||
        !_hasNext ||
        _loading) {
      return;
    }
    final version = _loadVersion;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref.read(groupsApiProvider).myInvites(page: next);
      if (!mounted || version != _loadVersion) return;
      setState(() {
        _items = {
          for (final invite in _items) invite.inviteId: invite,
          for (final invite in page.items) invite.inviteId: invite,
        }.values.toList();
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted || version != _loadVersion) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _respond(V2GroupInvite invite, bool accept) async {
    if (_expired || _responding || _loading || _loadingMore) return;
    final groupId = invite.group?['group_id'];
    if (groupId is! int || groupId <= 0 || invite.inviteId <= 0) return;
    setState(() => _responding = true);
    final l10n = AppLocalizations.of(context);
    try {
      final receipt = await ref
          .read(groupsApiProvider)
          .respondInvite(inviteId: invite.inviteId, accept: accept);
      if (!mounted || _expired) return;
      if (receipt.inviteId != invite.inviteId ||
          receipt.groupId != groupId ||
          receipt.status != (accept ? 'accepted' : 'rejected')) {
        throw const FormatException('Invalid invite response');
      }
      final key = accept
          ? 'group.invite_response.accepted'
          : 'group.invite_response.rejected';
      final slug = invite.group?['slug'];
      if (accept) widget.onAccepted();
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(l10n.t(key)),
          action:
              accept &&
                  slug is String &&
                  slug.trim().isNotEmpty &&
                  slug != '.' &&
                  slug != '..' &&
                  !slug.contains('/') &&
                  !slug.contains('\\')
              ? SnackBarAction(
                  label: l10n.t('group.invite_open_group'),
                  onPressed: () {
                    if (mounted && !_expired) {
                      context.push('/groups/${Uri.encodeComponent(slug)}');
                    }
                  },
                )
              : null,
        ),
      );
    } catch (_) {
      if (!mounted || _expired) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.invite_response.unknown'))),
      );
    } finally {
      if (mounted && !_expired) {
        await _load();
        if (mounted && !_expired) setState(() => _responding = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    if (_loading) return const LoadingView();
    if (_error != null) return ErrorView(error: _error!, onRetry: _load);
    if (_items.isEmpty && !_hasNext) {
      return EmptyView(
        message: l10n.t(
          widget.inviteId == null
              ? 'group.invites_empty'
              : 'group.invites_target_unavailable',
        ),
      );
    }
    final topInset = MediaQuery.paddingOf(context).top;
    return RefreshIndicator(
      edgeOffset: topInset,
      onRefresh: () async {
        if (!_responding) await _load();
      },
      child: ListView.builder(
        padding: EdgeInsets.fromLTRB(16, topInset + 8, 16, 108),
        itemCount: _items.length + (_hasNext ? 1 : 0),
        itemBuilder: (_, i) {
          if (i >= _items.length) {
            return Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Center(
                child: _loadingMore
                    ? const SizedBox.square(
                        dimension: 24,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : FilledButton.tonal(
                        style: FilledButton.styleFrom(
                          shape: const StadiumBorder(),
                        ),
                        onPressed: _responding ? null : _loadMore,
                        child: Text(l10n.t('common.more')),
                      ),
              ),
            );
          }
          final inv = _items[i];
          final group = inv.group;
          final groupName = group != null
              ? (group['name'] as String? ?? l10n.t('group.group'))
              : l10n.t('group.group');
          final message = inv.message ?? '';
          return Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: SurfaceCard(
              padding: const EdgeInsets.fromLTRB(16, 14, 12, 14),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  AppAvatar(
                    url: group != null ? group['avatar_url'] as String? : null,
                    size: 44,
                    name: groupName,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          groupName,
                          style: theme.textTheme.titleSmall?.copyWith(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        const SizedBox(height: 2),
                        Text(
                          '${l10n.t('group.invite_from')} @${inv.inviter.username}',
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        if (message.isNotEmpty) ...[
                          const SizedBox(height: 6),
                          Text(
                            message,
                            style: theme.textTheme.bodyMedium?.copyWith(
                              height: 1.55,
                            ),
                            maxLines: 3,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ],
                      ],
                    ),
                  ),
                  Column(
                    children: [
                      IconButton(
                        tooltip: l10n.t('group.invite_response.accept'),
                        visualDensity: VisualDensity.compact,
                        color: theme.colorScheme.primary,
                        icon: const Icon(Icons.check_rounded),
                        onPressed: _responding || _loadingMore
                            ? null
                            : () => _respond(inv, true),
                      ),
                      IconButton(
                        tooltip: l10n.t('group.invite_response.reject'),
                        visualDensity: VisualDensity.compact,
                        color: theme.colorScheme.error,
                        icon: const Icon(Icons.close_rounded),
                        onPressed: _responding || _loadingMore
                            ? null
                            : () => _respond(inv, false),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
