part of 'conversation_screen.dart';

mixin _ConversationHistory on _ConversationController {
  @override
  void _reload() {
    unawaited(_loadReadStatus());
    unawaited(
      _load(background: !_filters.active && !_loading && _error == null),
    );
  }

  void _openMessageSearch() {
    _readCommit?.cancel();
    _readCommit = null;
    _seenThrough = 0;
    setState(() => _searchOpen = true);
    _updateVisibility();
  }

  Future<List<ChatSearchSender>> _loadSearchSenders() async {
    final current = _binding.capture();
    if (!current()) return [];
    final self = AppLocalizations.of(context).t('chat.search_self');
    final conversationId = widget.conversationId;
    final conversation = await ref
        .read(chatApiProvider)
        .getDirectConversation(conversationId);
    if (!current()) return [];
    final peer = conversation?.participant;
    final viewer = _viewerId;
    return [
      if (viewer != null) (id: viewer, name: self),
      if (peer != null && peer.userId > 0 && peer.userId != viewer)
        (
          id: peer.userId,
          name: peer.displayName.isEmpty ? peer.username : peer.displayName,
        ),
    ];
  }

  void _searchMessages(ChatMessageFilters filters) {
    for (final request in [
      ..._messageFetches.values,
      ..._reactionRequests.values,
    ]) {
      request.cancel();
    }
    _messageFetches.clear();
    _reactionRequests.clear();
    _deferredUpdates.clear();
    setState(() {
      _filters = filters;
      _messages = [];
      _hasNext = false;
    });
    unawaited(_load());
  }

  void _closeMessageSearch() {
    setState(() => _searchOpen = false);
    _searchMessages(const ChatMessageFilters());
    _updateVisibility();
  }

  Future<void> _load({bool background = false}) async {
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    if (!background) unawaited(_loadViewer(ownsPage));
    final revision = ++_readRevision;
    final filters = _filters;
    final changes = <int, V2DirectMessage?>{};
    _liveDirectChanges = changes;
    _loadingLatest = true;
    bool current() => ownsPage() && revision == _readRevision;
    if (!background || _loadingOlder) {
      setState(() {
        _loadingOlder = false;
        if (!background) {
          _loading = true;
          _error = null;
        }
      });
    }
    try {
      final page = await ref
          .read(chatApiProvider)
          .listDirectMessages(
            conversationId: widget.conversationId,
            page: 1,
            size: 20,
            markRead: false,
            search: filters.query,
            senderId: filters.senderId,
            startAt: filters.startAt,
            endAt: filters.endAt,
          );
      if (!current()) return;
      setState(() {
        final oldestRefreshed = page.items.firstOrNull;
        final byId = {
          if (background && page.hasNext && oldestRefreshed != null)
            for (final message in _messages)
              if (_newestFirst(message, oldestRefreshed) > 0)
                message.messageId: message,
          for (final message in page.items) message.messageId: message,
        };
        for (final entry in changes.entries) {
          final message = entry.value;
          if (message == null) {
            byId.remove(entry.key);
          } else {
            byId[entry.key] = message;
          }
        }
        if (background) {
          for (final message in _messages) {
            if (!byId.containsKey(message.messageId)) {
              _trackDeletion(message.messageId);
            }
          }
        }
        _messages =
            byId.values
                .where(
                  (message) => !_deletedMessages.contains(message.messageId),
                )
                .map(_withoutDeletedQuote)
                .toList()
              ..sort(_newestFirst);
        if (!background || _page == 1 || !page.hasNext) {
          _page = 1;
          _hasNext = page.hasNext;
        }
        _loading = false;
      });
    } catch (e) {
      if (!current() || background) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    } finally {
      if (identical(_liveDirectChanges, changes)) _liveDirectChanges = null;
      if (current()) {
        _loadingLatest = false;
        _scheduleReadSync();
      }
    }
  }

  int _newestFirst(V2DirectMessage left, V2DirectMessage right) {
    final leftTime =
        DateTime.tryParse(left.createdAt)?.millisecondsSinceEpoch ?? 0;
    final rightTime =
        DateTime.tryParse(right.createdAt)?.millisecondsSinceEpoch ?? 0;
    final byTime = rightTime.compareTo(leftTime);
    return byTime == 0 ? right.messageId.compareTo(left.messageId) : byTime;
  }

  Future<void> _loadViewer(bool Function() current) async {
    try {
      final pair = await ref.read(tokenStoreProvider).read();
      final userId = pair == null
          ? null
          : realtimeUserIdFromAccessToken(pair.accessToken);
      if (current() && _viewerId != userId) setState(() => _viewerId = userId);
    } catch (_) {
      // The backend still authenticates every request. Keep actions hidden if ownership is unknown.
      if (current() && _viewerId != null) setState(() => _viewerId = null);
    }
  }

  bool _canDelete(V2DirectMessage message) =>
      message.conversationId == widget.conversationId &&
      message.author.userId == _viewerId &&
      message.canDelete &&
      !message.isDeleted;

  Future<void> _deleteDirectMessage(V2DirectMessage message) async {
    final current = _binding.capture();
    if (!current() || !_canDelete(message) || _deletingMessageId != null) {
      return;
    }
    setState(() => _deletingMessageId = message.messageId);
    final l10n = AppLocalizations.of(context);
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.t('chat.delete_message')),
          content: Text(l10n.t('chat.delete_direct_message_body')),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              key: const Key('dm-delete-confirm-button'),
              onPressed: () => Navigator.of(context).pop(true),
              child: Text(l10n.t('common.delete')),
            ),
          ],
        ),
      );
      if (confirmed != true || !current() || !_canDelete(message)) return;
      await ref
          .read(chatApiProvider)
          .deleteDirectMessage(
            conversationId: message.conversationId,
            messageId: message.messageId,
          );
      if (!current()) return;
      setState(() => _removeMessage(message.messageId));
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (current()) setState(() => _deletingMessageId = null);
    }
  }

  @override
  Future<void> _loadOlder() async {
    if (_loading || _loadingLatest || _loadingOlder || !_hasNext) return;
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    final revision = _readRevision;
    final filters = _filters;
    bool current() => ownsPage() && revision == _readRevision;
    final changes = <int, V2DirectMessage?>{};
    _liveDirectChanges = changes;
    setState(() => _loadingOlder = true);
    final nextPage = _page + 1;
    try {
      // Page-based history only — server has no reliable `before` cursor.
      final page = await ref
          .read(chatApiProvider)
          .listDirectMessages(
            conversationId: widget.conversationId,
            page: nextPage,
            size: 20,
            markRead: false,
            search: filters.query,
            senderId: filters.senderId,
            startAt: filters.startAt,
            endAt: filters.endAt,
          );
      if (!current()) return;
      if (page.page != nextPage) {
        throw const FormatException('Unexpected direct history page');
      }
      final existing = _messages.map((m) => m.messageId).toSet();
      final older = page.items.reversed
          .where(
            (m) =>
                !existing.contains(m.messageId) &&
                !_deletedMessages.contains(m.messageId) &&
                !(changes.containsKey(m.messageId) &&
                    changes[m.messageId] == null),
          )
          .map(_withoutDeletedQuote)
          .toList();
      setState(() {
        _messages = [..._messages, ...older];
        _page = nextPage;
        _hasNext = page.hasNext;
        _loadingOlder = false;
      });
    } catch (e) {
      if (!current()) return;
      setState(() => _loadingOlder = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (identical(_liveDirectChanges, changes)) _liveDirectChanges = null;
      if (current()) _scheduleReadSync();
    }
  }

  int _quoteRequest = 0;
  void _revealQuote(int id) {
    final request = ++_quoteRequest;
    final scope = _binding.capture();
    final revision = _readRevision;
    unawaited(
      revealChatQuote(
        id: id,
        scroll: _scrollController,
        keys: _bubbleKeys,
        ids: () => [for (final message in _messages) message.messageId],
        loadOlder: _loadOlder,
        hasOlder: () => _hasNext && !_loadingOlder,
        current: () =>
            scope() && request == _quoteRequest && revision == _readRevision,
      ),
    );
  }
}
