part of 'conversation_screen.dart';

abstract class _ConversationController
    extends ConsumerState<ConversationScreen> {
  final _scrollController = ScrollController();
  final _composer = TextEditingController();
  double _composerHeight = 84;
  late final ChatReconnectController _connection;
  ChatRealtimeBinding get _binding => _connection.binding;
  ChatTyping get _typing => _connection.typing;
  final _viewport = GlobalKey();
  final _bubbleKeys = <int, GlobalKey>{};
  Timer? _readSyncTimer;
  CancelToken? _readStatusRequest, _readCommit;
  bool _readReady = false, _measureQueued = false;
  int _seenThrough = 0, _lastRead = 0, _peerRead = 0;
  int _readRevision = 0;
  bool _searchOpen = false;
  var _filters = const ChatMessageFilters();
  List<V2DirectMessage> _messages = [];
  Map<int, V2DirectMessage?>? _liveDirectChanges;
  final _deletedMessages = <int>{};
  final _messageFetches = <int, CancelToken>{};
  final _reactionRequests = <int, CancelToken>{};
  final _deferredUpdates = <int>{};
  final _attachments = <PlatformFile>[];
  final _uploadedAttachments = Map<PlatformFile, int>.identity();
  final _animateIds = <int>{};
  V2DirectMessage? _replyTo;
  CancelToken? _sendRequest;
  int? _viewerId;
  int? _deletingMessageId;
  bool _loading = true;
  bool _loadingLatest = false;
  bool _loadingOlder = false;
  bool _hasNext = false;
  bool _sending = false;
  bool _pickingAttachment = false;
  int _page = 1;
  Object? _error;

  void _reload();
  Future<void> _loadOlder();

  @override
  void initState() {
    super.initState();
    _connection = ChatReconnectController(
      ref: ref,
      onEvent: _onRealtime,
      onReset: _reset,
      onReload: _reload,
      scope: ChatTypingScope.direct,
      scopeId: () => widget.conversationId,
      ownId: () => _viewerId,
      onChange: () {
        if (mounted) setState(() {});
      },
      onStateChange: (_) => _updateVisibility(),
    );
    _scrollController.addListener(_onScroll);
    _reload();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _updateVisibility();
  }

  @override
  void didUpdateWidget(covariant ConversationScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.conversationId != widget.conversationId) {
      _binding.changeRoute();
    }
  }

  void _reset() {
    _readRevision++;
    _readSyncTimer?.cancel();
    _readSyncTimer = null;
    _readStatusRequest?.cancel();
    _readCommit?.cancel();
    _readStatusRequest = _readCommit = null;
    _readReady = false;
    _seenThrough = _lastRead = _peerRead = 0;
    _bubbleKeys.clear();
    _typing.reset(notify: false);
    _liveDirectChanges = null;
    _viewerId = _deletingMessageId = null;
    _cancelDraftRequests();
    setState(() {
      _messages = [];
      _searchOpen = false;
      _filters = const ChatMessageFilters();
      _deletedMessages.clear();
      _attachments.clear();
      _uploadedAttachments.clear();
      _animateIds.clear();
      _replyTo = null;
      _composer.clear();
      _page = 1;
      _error = null;
      _loading = true;
      _loadingLatest = false;
      _hasNext = _loadingOlder = _sending = false;
      _pickingAttachment = false;
    });
  }

  @override
  void dispose() {
    _readSyncTimer?.cancel();
    _readStatusRequest?.cancel();
    _readCommit?.cancel();
    _connection.stopTyping();
    _cancelDraftRequests();
    _connection.dispose();
    _scrollController.removeListener(_onScroll);
    _composer.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  void _cancelDraftRequests() {
    _sendRequest?.cancel();
    _sendRequest = null;
    for (final request in [
      ..._messageFetches.values,
      ..._reactionRequests.values,
    ]) {
      request.cancel();
    }
    _messageFetches.clear();
    _reactionRequests.clear();
    _deferredUpdates.clear();
  }

  void _onScroll() {
    _observeDisplayedMessages();
    if (!_scrollController.hasClients || _loadingOlder || !_hasNext) return;
    // reverse:true — older messages load near maxScrollExtent.
    if (_scrollController.position.pixels >=
        _scrollController.position.maxScrollExtent - 80) {
      _loadOlder();
    }
  }

  int? _eventInt(Object? value) {
    return value is int && value > 0 && value <= 9007199254740991
        ? value
        : null;
  }

  void _onRealtime(Map<String, dynamic> event) {
    if (!mounted || _typing.receive(event)) return;
    final type = event['type'];
    final data = event['data'];
    if (!mounted ||
        data is! Map ||
        _eventInt(data['conversation_id']) != widget.conversationId) {
      return;
    }
    if (type == 'direct_message_deleted') {
      final messageId = _eventInt(data['message_id']);
      if (messageId == null) return;
      setState(() => _removeMessage(messageId));
      return;
    }
    if (type == 'direct_read_updated') {
      final readerId = _eventInt(data['reader_id']);
      final cursor = _eventInt(data['last_read_message_id']);
      if (readerId == null || cursor == null) return;
      if (_viewerId == null) {
        unawaited(_loadReadStatus());
      } else if (readerId == _viewerId) {
        if (cursor > _lastRead) setState(() => _lastRead = cursor);
      } else if (cursor > _peerRead) {
        setState(() => _peerRead = cursor);
      }
      return;
    }
    if (_filters.active) return;
    if (type == 'direct_message_updated') {
      final messageId = _eventInt(data['message_id']);
      if (messageId == null) return;
      if (_reactionRequests.containsKey(messageId)) {
        _deferredUpdates.add(messageId);
      } else {
        unawaited(_refreshMessage(messageId));
      }
      return;
    }

    if (type != 'direct_message') return;
    final rawMessage = data['direct_message'];
    if (rawMessage is! Map<String, dynamic> ||
        _eventInt(rawMessage['conversation_id']) != widget.conversationId ||
        _eventInt(rawMessage['message_id']) == null ||
        rawMessage['content'] is! String ||
        rawMessage['created_at'] is! String ||
        rawMessage['is_deleted'] != false) {
      return;
    }
    final author = rawMessage['author'];
    if (author is! Map || _eventInt(author['user_id']) == null) return;

    try {
      final message = V2DirectMessage.fromJson(rawMessage);
      if (_deletedMessages.contains(message.messageId)) return;
      final atLatest =
          !_scrollController.hasClients || _scrollController.offset < 80;
      setState(() {
        _animateIds.add(message.messageId);
        _upsertMessage(message);
      });
      if (atLatest && _visibleView) {
        WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
      }
    } catch (_) {
      // Ignore malformed realtime payloads.
    }
  }

  V2DirectMessage _withoutDeletedQuote(V2DirectMessage message) =>
      _deletedMessages.contains(message.replyTo?.messageId)
      ? message.withoutReply()
      : message;

  void _upsertMessage(V2DirectMessage message, {bool insert = true}) {
    if (_filters.active ||
        message.conversationId != widget.conversationId ||
        _deletedMessages.contains(message.messageId)) {
      return;
    }
    final index = _messages.indexWhere((m) => m.messageId == message.messageId);
    if (index < 0 && !insert) return;
    final refreshed = _withoutDeletedQuote(message);
    _liveDirectChanges?[message.messageId] = refreshed;
    if (index >= 0) {
      _messages[index] = refreshed;
    } else {
      // reverse:true list expects newest-first.
      _messages.insert(0, refreshed);
    }
  }

  void _removeMessage(int messageId) {
    _trackDeletion(messageId);
    _messages = _messages
        .where((item) => item.messageId != messageId)
        .map(_withoutDeletedQuote)
        .toList();
  }

  void _trackDeletion(int messageId) {
    _deletedMessages.add(messageId);
    _liveDirectChanges?[messageId] = null;
    _messageFetches.remove(messageId)?.cancel();
    _reactionRequests.remove(messageId)?.cancel();
    _deferredUpdates.remove(messageId);
    _bubbleKeys.remove(messageId);
    if (_seenThrough == messageId) _seenThrough = 0;
    if (_replyTo?.messageId == messageId) _replyTo = null;
  }

  V2DirectMessage? _visibleMessage(int messageId) => _messages
      .where((item) => item.messageId == messageId && !item.isDeleted)
      .firstOrNull;

  Future<void> _refreshMessage(int messageId) async {
    final ownsPage = _binding.capture();
    if (!ownsPage() || _visibleMessage(messageId) == null) return;
    _messageFetches.remove(messageId)?.cancel();
    final cancel = CancelToken();
    _messageFetches[messageId] = cancel;
    bool current() =>
        ownsPage() && identical(_messageFetches[messageId], cancel);
    try {
      final message = await ref
          .read(chatApiProvider)
          .getDirectMessage(
            conversationId: widget.conversationId,
            messageId: messageId,
            cancelToken: cancel,
          );
      if (current() && message.messageId == messageId && !message.isDeleted) {
        setState(() => _upsertMessage(message, insert: false));
      }
    } on ApiException catch (error) {
      if (current() && error.isNotFound) {
        setState(() => _removeMessage(messageId));
      }
    } catch (_) {
      // An unavailable optional update leaves the current visible history intact.
    } finally {
      if (current()) _messageFetches.remove(messageId);
    }
  }

  Future<void> _react(int messageId, String emoji) async {
    final ownsPage = _binding.capture();
    final message = _visibleMessage(messageId);
    if (!ownsPage() ||
        message == null ||
        _reactionRequests.containsKey(messageId)) {
      return;
    }
    final inFlight = _messageFetches.remove(messageId);
    if (inFlight != null) {
      inFlight.cancel();
      _deferredUpdates.add(messageId);
    }
    final cancel = CancelToken();
    setState(() => _reactionRequests[messageId] = cancel);
    bool current() =>
        ownsPage() && identical(_reactionRequests[messageId], cancel);
    try {
      final reacted = !message.reactions.any(
        (reaction) => reaction.emoji == emoji && reaction.reactedByMe,
      );
      final updated = await ref
          .read(chatApiProvider)
          .setDirectMessageReaction(
            conversationId: widget.conversationId,
            messageId: messageId,
            emoji: emoji,
            reacted: reacted,
            cancelToken: cancel,
          );
      if (current() && updated.messageId == messageId && !updated.isDeleted) {
        setState(() => _upsertMessage(updated, insert: false));
      }
    } catch (error) {
      if (current()) _showMessage(ErrorView.describe(context, error));
    } finally {
      if (current()) {
        setState(() => _reactionRequests.remove(messageId));
        if (_deferredUpdates.remove(messageId)) {
          unawaited(_refreshMessage(messageId));
        }
      }
    }
  }

  bool get _visibleView {
    final state = WidgetsBinding.instance.lifecycleState;
    return mounted &&
        !_searchOpen &&
        ModalRoute.of(context)?.isCurrent == true &&
        (state == null || state == AppLifecycleState.resumed);
  }

  void _updateVisibility() {
    final visible = _visibleView;
    _typing.setVisible(visible);
    if (visible) {
      _observeDisplayedMessages();
    } else {
      _readSyncTimer?.cancel();
      _readSyncTimer = null;
    }
  }

  void _observeDisplayedMessages() {
    if (_measureQueued || !_visibleView || _loading || _error != null) return;
    _measureQueued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _measureQueued = false;
      if (!_visibleView || _loading || _error != null) return;
      // Measure the visible list once the loading dissolve has finished.
      final viewportContext = _viewport.currentContext;
      final fade = viewportContext
          ?.findAncestorWidgetOfExactType<FadeTransition>();
      if (fade?.opacity.status == AnimationStatus.forward) {
        _observeDisplayedMessages();
        return;
      }
      final bounds = _globalBounds(_viewport);
      if (bounds == null) return;
      final viewport = Rect.fromLTRB(
        bounds.left,
        bounds.top +
            (_searchOpen
                ? 0
                : kToolbarHeight + MediaQuery.paddingOf(context).top),
        bounds.right,
        bounds.bottom - (_searchOpen ? 0 : _composerHeight),
      );
      if (viewport.isEmpty) return;
      for (final message in _messages) {
        if (message.isDeleted || message.messageId <= _seenThrough) continue;
        final bounds = _globalBounds(_bubbleKeys[message.messageId]);
        if (bounds != null && viewport.overlaps(bounds)) {
          _seenThrough = message.messageId;
        }
      }
      _scheduleReadSync();
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  Rect? _globalBounds(GlobalKey? key) {
    final object = key?.currentContext?.findRenderObject();
    if (object is! RenderBox || !object.attached || !object.hasSize) {
      return null;
    }
    return object.localToGlobal(Offset.zero) & object.size;
  }

  void _scheduleReadSync() {
    if (!_readReady ||
        _seenThrough <= _lastRead ||
        _readSyncTimer != null ||
        _readCommit != null ||
        !_visibleView ||
        _loading ||
        _error != null) {
      return;
    }
    final ownsPage = _binding.capture();
    _readSyncTimer = Timer(const Duration(milliseconds: 250), () async {
      _readSyncTimer = null;
      final through = _seenThrough;
      if (!ownsPage() ||
          !_visibleView ||
          _loading ||
          _error != null ||
          through <= _lastRead ||
          _visibleMessage(through) == null) {
        return;
      }
      final cancel = CancelToken();
      _readCommit = cancel;
      bool current() => ownsPage() && identical(_readCommit, cancel);
      var committed = false;
      try {
        final status = await ref
            .read(chatApiProvider)
            .setDirectReadStatus(
              conversationId: widget.conversationId,
              lastReadMessageId: through,
              cancelToken: cancel,
            );
        if (!current()) return;
        _applyReadStatus(status);
        committed = true;
      } catch (_) {
        // A display update or reconnection can retry without changing the visible history.
      } finally {
        if (current()) {
          _readCommit = null;
          if (committed) _scheduleReadSync();
        }
      }
    });
  }

  Future<void> _loadReadStatus() async {
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    _readStatusRequest?.cancel();
    final cancel = CancelToken();
    _readStatusRequest = cancel;
    bool current() => ownsPage() && identical(_readStatusRequest, cancel);
    try {
      final status = await ref
          .read(chatApiProvider)
          .getDirectReadStatus(
            conversationId: widget.conversationId,
            cancelToken: cancel,
          );
      if (current()) _applyReadStatus(status);
    } catch (_) {
      // Legacy servers or temporary failures can still display the conversation.
    } finally {
      if (current()) {
        _readStatusRequest = null;
        _scheduleReadSync();
      }
    }
  }

  void _applyReadStatus(V2DirectReadStatus status) {
    if (status.conversationId != widget.conversationId) return;
    setState(() {
      _readReady = true;
      final own = status.lastReadMessageId ?? 0;
      final peer = status.participantLastReadMessageId ?? 0;
      if (own > _lastRead) _lastRead = own;
      if (peer > _peerRead) _peerRead = peer;
    });
  }

  void _scrollToBottom() {
    if (!_scrollController.hasClients) return;
    if (AppMotion.reduced(context)) {
      _scrollController.jumpTo(0);
      return;
    }
    _scrollController.animateTo(
      0,
      duration: AppMotion.baseOf(context),
      curve: AppMotion.curveOf(context),
    );
  }

  void _showMessage(String text) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
}
