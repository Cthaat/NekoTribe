part of 'channel_screen.dart';

mixin _ChannelHistory on _ChannelController {
  @override
  Future<void> _loadOlder() async {
    if (_loading || _loadingOlder || !_hasNext) return;
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    final revision = _readRevision;
    final filters = _filters;
    bool current() => ownsPage() && revision == _readRevision;
    final changes = <int, V2ChatMessage?>{};
    _liveChannelChanges = changes;
    setState(() => _loadingOlder = true);
    final nextPage = _page + 1;
    try {
      // Page-based history only — server has no reliable `before` cursor.
      final page = await ref
          .read(chatApiProvider)
          .listMessages(
            channelId: widget.channelId,
            page: nextPage,
            search: filters.query,
            senderId: filters.senderId,
            startAt: filters.startAt,
            endAt: filters.endAt,
          );
      if (!current()) return;
      final existing = _messages.map((m) => m.messageId).toSet();
      final older = page.items.reversed
          .where(
            (m) =>
                !existing.contains(m.messageId) &&
                !(changes.containsKey(m.messageId) &&
                    changes[m.messageId] == null) &&
                !_deletedSearchResults.contains(m.messageId),
          )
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
      if (identical(_liveChannelChanges, changes)) _liveChannelChanges = null;
    }
  }

  void _openMessageSearch() {
    _clearPendingRead();
    setState(() => _searchOpen = true);
    _typing.setVisible(false);
  }

  Future<List<ChatSearchSender>> _loadSearchSenders() async {
    final current = _binding.capture();
    if (!current()) return [];
    final members = await ref.read(chatApiProvider).listMembers(widget.groupId);
    if (!current()) return [];
    return [
      for (final member in members)
        if (member.userId > 0 && member.userId <= 9007199254740991)
          (
            id: member.userId,
            name: member.displayName.isEmpty
                ? member.username
                : member.displayName,
          ),
    ];
  }

  Future<void> _startChannelCall(CallMode mode) async {
    final scope = _binding.capture();
    final selection = ++_callSelection;
    bool current() =>
        mounted &&
        scope() &&
        selection == _callSelection &&
        ModalRoute.isCurrentOf(context) == true;
    if (!current() || ref.read(callControllerProvider).phase != null) return;
    try {
      final tokens = await ref.read(tokenStoreProvider).read();
      if (!current() || tokens == null) return;
      final self = realtimeUserIdFromAccessToken(tokens.accessToken);
      if (self == null) return;
      final members = (await _loadSearchSenders())
          .where((member) => member.id != self)
          .toList();
      if (!current()) return;
      final member = await showDialog<ChatSearchSender>(
        context: context,
        builder: (context) {
          final l10n = AppLocalizations.of(context);
          return SimpleDialog(
            title: Text(l10n.t('call.select_member')),
            children: [
              if (members.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 24),
                  child: Text(l10n.t('call.no_members')),
                ),
              for (final member in members)
                SimpleDialogOption(
                  onPressed: () =>
                      Navigator.of(context).pop(scope() ? member : null),
                  child: Text(member.name),
                ),
            ],
          );
        },
      );
      if (!current() || member == null) return;
      final conversation = await ref
          .read(chatApiProvider)
          .openConversation(userId: member.id);
      if (!current()) return;
      await ref
          .read(callControllerProvider)
          .start(
            conversationId: conversation.conversationId,
            mode: mode,
            peerId: member.id,
            peerName: member.name,
            current: current,
          );
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    }
  }

  void _searchMessages(ChatMessageFilters filters) {
    _clearPendingRead();
    setState(() {
      _filters = filters;
      _messages = [];
      _hasNext = false;
    });
    _typing.setVisible(_visibleChannel);
    unawaited(_load());
  }

  void _closeMessageSearch() {
    setState(() => _searchOpen = false);
    _searchMessages(const ChatMessageFilters());
  }

  int _quoteRequest = 0;
  void _revealQuote(int id) {
    final request = ++_quoteRequest;
    final scope = _binding.capture();
    final revision = _readRevision;
    unawaited(
      revealChatQuote(
        id: id,
        scroll: _scroll,
        keys: _bubbleKeys,
        ids: () => [for (final message in _messages) message.messageId],
        loadOlder: _loadOlder,
        hasOlder: () => _hasNext && !_loadingOlder,
        current: () =>
            scope() && request == _quoteRequest && revision == _readRevision,
      ),
    );
  }

  String get _appBarTitle {
    final name = widget.channelName?.trim();
    if (name != null && name.isNotEmpty) return '#$name';
    return '#${widget.channelId}';
  }

  void _loadMembers() {
    if (!_binding.capture()()) return;
    _clearPendingRead();
    final pending = ref.read(chatApiProvider).listMembers(widget.groupId);
    setState(() {
      _members = pending;
    });
    _typing.setVisible(false);
  }

  void _closeMembers() {
    setState(() => _members = null);
    _typing.setVisible(_visibleChannel);
  }

  Widget _buildMembers(
    Future<List<V2ChatMember>> members,
    AppLocalizations l10n,
  ) {
    final format = MaterialLocalizations.of(context);
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _closeMembers();
      },
      child: Scaffold(
        extendBodyBehindAppBar: true,
        appBar: LiquidGlassAppBar(
          leading: BackButton(
            key: const Key('chat-channel-members'),
            onPressed: _closeMembers,
          ),
          title: Text(l10n.t('group.members_title')),
          actions: [
            IconButton(
              tooltip: l10n.t('chat.members_refresh'),
              onPressed: _loadMembers,
              icon: const Icon(Icons.refresh),
            ),
          ],
        ),
        body: FutureBuilder<List<V2ChatMember>>(
          future: members,
          builder: (context, snapshot) {
            if (snapshot.connectionState != ConnectionState.done) {
              return const LoadingView();
            }
            if (snapshot.hasError) {
              return ErrorView(error: snapshot.error!, onRetry: _loadMembers);
            }
            final rows = snapshot.requireData;
            if (rows.isEmpty) {
              return EmptyView(message: l10n.t('chat.members_empty'));
            }
            return ListView.builder(
              padding: EdgeInsets.only(top: MediaQuery.paddingOf(context).top),
              itemCount: rows.length,
              itemBuilder: (context, index) {
                final member = rows[index];
                final role = switch (member.role) {
                  'owner' => l10n.t('chat.member_owner'),
                  'admin' => l10n.t('chat.member_admin'),
                  'moderator' => l10n.t('chat.member_moderator'),
                  _ => l10n.t('group.members_title'),
                };
                final seen = member.lastSeenAt?.toLocal();
                return ListTile(
                  leading: AppAvatar(url: member.avatarUrl),
                  title: Text(
                    member.displayName.isEmpty
                        ? member.username
                        : member.displayName,
                  ),
                  subtitle: Text(
                    [
                      role,
                      if (member.status == 'muted')
                        l10n.t('chat.member_silenced'),
                      if (member.onlineStatus == 'online')
                        l10n.t('chat.member_online'),
                      if (member.onlineStatus == 'offline')
                        l10n.t('chat.member_offline'),
                      if (seen != null)
                        '${format.formatShortDate(seen)} ${format.formatTimeOfDay(TimeOfDay.fromDateTime(seen))}',
                    ].join(' · '),
                  ),
                );
              },
            );
          },
        ),
      ),
    );
  }
}
