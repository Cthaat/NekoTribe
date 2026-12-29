part of 'notifications_screen.dart';

extension _MailboxActions on _NotificationsScreenState {
  Future<void> _mutate(
    Future<void> Function(NotificationsApi) change, {
    bool refreshOnFailure = false,
    int? collapse,
  }) async {
    final sameOwner = _captureMailboxOwner();
    if (!sameOwner()) return;
    try {
      await change(ref.read(notificationsApiProvider));
      if (!sameOwner()) return;
      if (unreadSummaryEnabled) {
        unawaited(ref.read(unreadSummaryProvider.notifier).refresh());
      }
      if (collapse != null) {
        _update(() => _collapsing.add(collapse));
        final duration = AppMotion.resolve(context, AppMotion.base);
        if (duration != Duration.zero) await Future<void>.delayed(duration);
      }
      if (sameOwner()) await _load(soft: true);
    } catch (error) {
      if (!sameOwner()) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
      if (refreshOnFailure || error is FormatException) await _load(soft: true);
    } finally {
      if (sameOwner() && collapse != null) {
        _update(() => _collapsing.remove(collapse));
      }
    }
  }

  Future<void> _markAllRead() => _mutate((api) => api.markAllRead());

  bool get _canMarkListed =>
      !_showDeleted &&
      !_loading &&
      !_refreshing &&
      !_markingListed &&
      _items.any(
        (item) => !item.readFlag && !item.isDeleted && item.notificationId > 0,
      );

  Future<void> _markListedRead() async {
    if (!_canMarkListed) return;
    final ids = _items
        .where((item) => !item.readFlag && !item.isDeleted)
        .map((item) => item.notificationId)
        .where((id) => id > 0 && id <= 9007199254740991)
        .toSet()
        .toList();
    final sameOwner = _captureMailboxOwner();
    if (ids.isEmpty || !sameOwner()) return;
    _update(() => _markingListed = true);
    try {
      await _mutate((api) async {
        for (var start = 0; start < ids.length && sameOwner(); start += 1000) {
          final end = start + 1000 < ids.length ? start + 1000 : ids.length;
          await api.markRead(ids.sublist(start, end));
        }
      }, refreshOnFailure: true);
    } finally {
      if (mounted) _update(() => _markingListed = false);
    }
  }

  Future<void> _setRead(V2Notification item, bool isRead) => _mutate(
    (api) =>
        api.setReadStatus(notificationId: item.notificationId, isRead: isRead),
    collapse: _unreadOnly && isRead ? item.notificationId : null,
  );

  Future<void> _delete(V2Notification item) => _mutate(
    (api) => api.deleteNotification(item.notificationId),
    collapse: item.notificationId,
  );

  Future<void> _restore(V2Notification item) => _mutate(
    (api) => api.restoreNotification(item.notificationId),
    collapse: item.notificationId,
  );

  List<Widget> _mailboxActions(AppLocalizations l10n) => [
    if (unreadSummaryEnabled && ref.watch(authSessionProvider).isAuthenticated)
      IconButton(
        tooltip: l10n.t('unread.summary'),
        icon: const Icon(Icons.inbox_outlined),
        onPressed: () => showModalBottomSheet<void>(
          context: context,
          isScrollControlled: true,
          builder: (_) => const UnreadSummarySheet(),
        ),
      ),
    _filterMenu(l10n),
    IconButton(
      key: const Key('notifications-toggle-trash'),
      onPressed: () {
        _update(() {
          _showDeleted = !_showDeleted;
          _items = [];
        });
        unawaited(_load());
      },
      icon: Icon(_showDeleted ? Icons.inbox_outlined : Icons.delete_outline),
      tooltip: l10n.t(
        _showDeleted ? 'notification.inbox' : 'notification.trash',
      ),
    ),
    if (!_showDeleted)
      IconButton(
        key: const Key('notifications-mark-listed-read'),
        onPressed: _canMarkListed ? _markListedRead : null,
        icon: Icon(
          Icons.playlist_add_check,
          semanticLabel: l10n.t('notification.mark_listed_read'),
        ),
        tooltip: l10n.t('notification.mark_listed_read'),
      ),
    if (!_showDeleted)
      IconButton(
        key: const Key('notifications-mark-all-read'),
        onPressed: _markAllRead,
        icon: Icon(
          Icons.done_all,
          semanticLabel: l10n.t('notification.mark_all_read'),
        ),
        tooltip: l10n.t('notification.mark_all_read'),
      ),
  ];
}
