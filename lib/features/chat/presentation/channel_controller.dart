part of 'channel_screen.dart';

abstract class _ChannelController extends ConsumerState<ChannelScreen> {
  final _composer = TextEditingController();
  double _composerHeight = 84;
  bool _searchOpen = false;
  Future<List<V2ChatMember>>? _members;
  var _filters = const ChatMessageFilters();
  final _deletedSearchResults = <int>{};
  final _bubbleKeys = <int, GlobalKey>{};
  final _animateIds = <int>{};
  final _scroll = ScrollController();
  late final ChatReconnectController _connection;
  ChatRealtimeBinding get _binding => _connection.binding;
  ChatTyping get _typing => _connection.typing;
  int _readRevision = 0;
  Timer? _readTimer;
  int _pendingRead = 0;
  bool _syncingRead = false;
  bool _loadingMessageActions = false;
  bool? _canManageChannel;
  int? _currentUserId;
  int _callSelection = 0;
  final _pendingMessageActions = <int>{};
  final _pendingReactions = <int>{};
  List<V2ChatMessage> _messages = [];
  Map<int, V2ChatMessage?>? _liveChannelChanges;
  final List<PlatformFile> _attachments = [];
  final Map<PlatformFile, int> _uploadedAttachments = Map.identity();
  CancelToken? _attachmentUpload;
  V2ChatMessage? _replyTo;
  bool _loading = true;
  bool _loadingOlder = false;
  bool _hasNext = false;
  bool _sending = false;
  bool _pickingAttachment = false;
  int _page = 1;
  Object? _error;

  Future<void> _loadOlder();

  @override
  void initState() {
    super.initState();
    _connection = ChatReconnectController(
      ref: ref,
      onEvent: _onRealtime,
      onReset: _reset,
      onReload: () => unawaited(_load()),
      scope: ChatTypingScope.channel,
      scopeId: () => widget.channelId,
      ownId: () => _currentUserId,
      onChange: () {
        if (mounted) setState(() {});
      },
      onStateChange: (_) => _typing.setVisible(_visibleChannel),
      onResume: () {
        _scheduleRead();
        if (mounted &&
            _page == 1 &&
            ModalRoute.of(context)?.isCurrent == true) {
          unawaited(_load());
        }
      },
    );
    _scroll.addListener(_onScroll);
    unawaited(_load());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _typing.setVisible(_visibleChannel);
  }

  @override
  void didUpdateWidget(covariant ChannelScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.channelId != widget.channelId ||
        oldWidget.groupId != widget.groupId) {
      _binding.changeRoute(nextChannelId: widget.channelId);
    }
  }

  void _reset() {
    _clearPendingRead();
    _typing.reset(notify: false);
    _attachmentUpload?.cancel();
    _attachmentUpload = null;
    _readRevision++;
    _liveChannelChanges = null;
    _loadingMessageActions = false;
    _canManageChannel = null;
    _currentUserId = null;
    _pendingMessageActions.clear();
    _pendingReactions.clear();
    setState(() {
      _members = null;
      _messages = [];
      _composer.clear();
      _searchOpen = false;
      _filters = const ChatMessageFilters();
      _deletedSearchResults.clear();
      _attachments.clear();
      _uploadedAttachments.clear();
      _bubbleKeys.clear();
      _animateIds.clear();
      _replyTo = null;
      _page = 1;
      _error = null;
      _loading = true;
      _hasNext = _loadingOlder = _sending = _pickingAttachment = false;
    });
    _typing.setVisible(_visibleChannel);
  }

  @override
  void dispose() {
    _clearPendingRead();
    _connection.stopTyping();
    _attachmentUpload?.cancel();
    _connection.dispose(beforeUnbind: () => _scroll.removeListener(_onScroll));
    _composer.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _onScroll() {
    if (!_scroll.hasClients || _loadingOlder || !_hasNext) return;
    // reverse:true — older messages load near maxScrollExtent.
    if (_scroll.position.pixels >= _scroll.position.maxScrollExtent - 80) {
      _loadOlder();
    }
  }

  void _onRealtime(Map<String, dynamic> event) {
    if (!mounted || _typing.receive(event)) return;
    final type = event['type'];
    final data = _eventData(event);
    if (data == null) return;

    if (type == 'chat_message_deleted') {
      _removeDeletedMessage(data);
      return;
    }
    if (_filters.active) return;

    if (type != 'chat_message' &&
        type != 'chat_message_created' &&
        type != 'chat_message_updated' &&
        type != 'chat_reaction_updated') {
      return;
    }

    final rawMessage = _messageData(data);
    if (rawMessage == null) return;
    final message = V2ChatMessage.fromJson(rawMessage);
    if (message.channelId != widget.channelId) return;
    if (!mounted) return;
    final existing = _messages
        .where((item) => item.messageId == message.messageId)
        .firstOrNull;
    if (type == 'chat_reaction_updated') {
      if (existing == null) return;
      final selected = existing.reactions
          .where((reaction) => reaction.reactedByMe)
          .map((reaction) => reaction.emoji)
          .toSet();
      final reactions = data['viewer_neutral'] == true
          ? message.reactions
                .map(
                  (reaction) => V2ChatReactionSummary(
                    emoji: reaction.emoji,
                    count: reaction.count,
                    reactedByMe: selected.contains(reaction.emoji),
                  ),
                )
                .toList()
          : message.reactions;
      setState(
        () => _upsertMessage(_copyMessage(existing, reactions: reactions)),
      );
      return;
    }
    if (data['viewer_neutral'] == true) {
      final canManage = _canManageChannel;
      final reacted = existing?.reactions
          .where((reaction) => reaction.reactedByMe)
          .map((reaction) => reaction.emoji)
          .toSet();
      setState(
        () => _upsertMessage(
          _copyMessage(
            message,
            reactions: message.reactions
                .map(
                  (reaction) => V2ChatReactionSummary(
                    emoji: reaction.emoji,
                    count: reaction.count,
                    reactedByMe: reacted?.contains(reaction.emoji) ?? false,
                  ),
                )
                .toList(),
            canDelete: canManage == null
                ? existing?.canDelete
                : canManage || _currentUserId == message.author.userId,
            canPin: canManage ?? existing?.canPin,
          ),
        ),
      );
      if (existing == null && canManage == null) {
        _pendingMessageActions.add(message.messageId);
        if (!_loadingMessageActions) unawaited(_resolveMessageActions());
      }
    } else {
      setState(() => _upsertMessage(message));
    }
    if (type == 'chat_message' || type == 'chat_message_created') {
      if (existing == null &&
          message.author.userId != _currentUserId &&
          message.messageId > _pendingRead) {
        _pendingRead = message.messageId;
        _scheduleRead();
      }
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
    }
  }

  Map<String, dynamic>? _eventData(Map<String, dynamic> event) {
    final data = _asMap(event['data']);
    if (data != null) return data;
    return _asMap(event['payload']);
  }

  Map<String, dynamic>? _asMap(Object? value) {
    if (value is Map<String, dynamic>) return value;
    if (value is Map) {
      return value.map((key, value) => MapEntry(key.toString(), value));
    }
    return null;
  }

  Map<String, dynamic>? _messageData(Map<String, dynamic> data) {
    final nested = _asMap(data['message']);
    if (nested != null) return nested;
    if (data.containsKey('message_id')) return data;
    return null;
  }

  int? _eventInt(Object? value) {
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value);
    return null;
  }

  void _removeDeletedMessage(Map<String, dynamic> data) {
    final eventChannelId = _eventInt(data['channel_id']);
    if (eventChannelId != null && eventChannelId != widget.channelId) return;
    final messageId = _eventInt(data['message_id']);
    if (messageId == null) return;
    if (!mounted) return;
    setState(() {
      if (_filters.active) _deletedSearchResults.add(messageId);
      _liveChannelChanges?[messageId] = null;
      _messages.removeWhere((message) => message.messageId == messageId);
      _bubbleKeys.remove(messageId);
      _animateIds.remove(messageId);
      if (_replyTo?.messageId == messageId) {
        _replyTo = null;
      }
    });
  }

  void _upsertMessage(V2ChatMessage message) {
    if (_filters.active) return;
    if (_liveChannelChanges?.containsKey(message.messageId) == true &&
        _liveChannelChanges?[message.messageId] == null) {
      return;
    }
    _liveChannelChanges?[message.messageId] = message;
    final index = _messages.indexWhere((m) => m.messageId == message.messageId);
    if (index >= 0) {
      _messages[index] = message;
    } else {
      // reverse:true list expects newest-first.
      if (!_loading) _animateIds.add(message.messageId);
      _messages.insert(0, message);
    }
  }

  Future<bool> _readMessageOwner(bool Function() current) async {
    try {
      final pair = await ref.read(tokenStoreProvider).read();
      if (!current() || pair == null) return false;
      final id = realtimeUserIdFromAccessToken(pair.accessToken);
      if (_currentUserId != id) setState(() => _currentUserId = id);
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<void> _resolveMessageActions() async {
    final current = _binding.capture();
    _loadingMessageActions = true;
    try {
      if (!await _readMessageOwner(current) || !current()) return;
      final channels = await ref
          .read(chatApiProvider)
          .listChannels(widget.groupId);
      if (!mounted || !current()) return;
      final canManage = channels.any(
        (channel) => channel.channelId == widget.channelId && channel.canManage,
      );
      _canManageChannel = canManage;
      setState(() {
        for (var index = 0; index < _messages.length; index++) {
          final message = _messages[index];
          if (_pendingMessageActions.contains(message.messageId)) {
            _messages[index] = _copyMessage(
              message,
              canDelete: canManage || _currentUserId == message.author.userId,
              canPin: canManage,
            );
          }
        }
        _pendingMessageActions.clear();
      });
    } catch (_) {
      // Keep the server-provided permissions until history can be reloaded.
    } finally {
      if (current()) _loadingMessageActions = false;
    }
  }

  Future<void> _load() async {
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    if (_currentUserId == null) unawaited(_readMessageOwner(ownsPage));
    final revision = ++_readRevision;
    bool current() => ownsPage() && revision == _readRevision;
    final api = ref.read(chatApiProvider);
    final channelId = widget.channelId;
    final filters = _filters;
    final changes = <int, V2ChatMessage?>{};
    _liveChannelChanges = changes;
    setState(() {
      _loading = true;
      _loadingOlder = false;
      _error = null;
    });
    try {
      final page = await api.listMessages(
        channelId: channelId,
        page: 1,
        search: filters.query,
        senderId: filters.senderId,
        startAt: filters.startAt,
        endAt: filters.endAt,
      );
      if (!current()) return;
      // Server returns ASC (oldest→newest within page). Store newest-first.
      setState(() {
        _liveChannelChanges = null;
        _pendingMessageActions.clear();
        _canManageChannel = null;
        _messages = page.items.reversed
            .where(
              (message) => !_deletedSearchResults.contains(message.messageId),
            )
            .toList();
        for (final entry in changes.entries) {
          final message = entry.value;
          if (message == null) {
            _messages.removeWhere((item) => item.messageId == entry.key);
          } else {
            _upsertMessage(message);
          }
        }
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
      });
      if (!filters.active && _visibleChannel) {
        final cursor = _displayedCursor();
        if (cursor > 0) {
          if (_pendingRead <= cursor) _pendingRead = 0;
          await _acknowledgeRead(cursor);
        }
      }
    } catch (e) {
      if (!current()) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    } finally {
      if (identical(_liveChannelChanges, changes)) _liveChannelChanges = null;
      if (current()) _scheduleRead();
    }
  }

  bool get _visibleChannel {
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    return mounted &&
        _members == null &&
        !_searchOpen &&
        ModalRoute.of(context)?.isCurrent == true &&
        (lifecycle == null || lifecycle == AppLifecycleState.resumed);
  }

  void _clearPendingRead() {
    _readTimer?.cancel();
    _readTimer = null;
    _pendingRead = 0;
  }

  int _displayedCursor({int? through}) => _messages.fold(
    0,
    (latest, message) =>
        (through == null || message.messageId <= through) &&
            message.messageId > latest
        ? message.messageId
        : latest,
  );

  void _scheduleRead() {
    if (_pendingRead == 0 ||
        _readTimer != null ||
        _syncingRead ||
        _loading ||
        !_visibleChannel) {
      return;
    }
    final current = _binding.capture();
    _readTimer = Timer(const Duration(milliseconds: 250), () async {
      _readTimer = null;
      if (!current() || _loading || !_visibleChannel) return;
      final cursor = _displayedCursor(through: _pendingRead);
      _pendingRead = 0;
      if (cursor == 0) return;
      _syncingRead = true;
      try {
        await _acknowledgeRead(cursor);
      } finally {
        _syncingRead = false;
        _scheduleRead();
      }
    });
  }

  Future<void> _acknowledgeRead(int cursor) async {
    try {
      await ref
          .read(chatApiProvider)
          .setChannelReadStatus(
            channelId: widget.channelId,
            lastReadMessageId: cursor,
          );
    } catch (_) {
      // Keep displayed messages and retry when history refreshes.
    }
  }

  void _scrollToBottom() {
    if (!_scroll.hasClients) return;
    // reverse:true — offset 0 is the newest messages.
    if (AppMotion.reduced(context)) {
      _scroll.jumpTo(0);
      return;
    }
    _scroll.animateTo(
      0,
      duration: AppMotion.baseOf(context),
      curve: AppMotion.curveOf(context),
    );
  }

  V2ChatMessage _copyMessage(
    V2ChatMessage message, {
    List<V2ChatReactionSummary>? reactions,
    bool? isPinned,
    bool? canDelete,
    bool? canPin,
  }) {
    return V2ChatMessage(
      messageId: message.messageId,
      channelId: message.channelId,
      groupId: message.groupId,
      messageType: message.messageType,
      content: message.content,
      author: message.author,
      replyTo: message.replyTo,
      media: message.media,
      reactions: reactions ?? message.reactions,
      isPinned: isPinned ?? message.isPinned,
      isDeleted: message.isDeleted,
      canDelete: canDelete ?? message.canDelete,
      canPin: canPin ?? message.canPin,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      editedAt: message.editedAt,
      deletedAt: message.deletedAt,
    );
  }
}
