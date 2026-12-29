part of 'ai_group_draft_screen.dart';

abstract class _AiGroupDraftController
    extends ConsumerState<AiGroupDraftScreen> {
  final _edited = TextEditingController();
  final _search = TextEditingController();
  String get _searchTerm => _search.text.trim();
  bool get _invalidSearch {
    final term = _searchTerm;
    final bytes = utf8.encode(term);
    return bytes.length > 256 ||
        utf8.decode(bytes) != term ||
        RegExp(r'[\x00-\x1f\x7f]').hasMatch(term);
  }

  GroupDraftKind _kind = GroupDraftKind.weeklyReport;
  bool _explicitSkill = false;
  List<GroupDraftConversation> _history = [];
  List<GroupDraftMessage> _messages = [];
  bool _forwardOnly = false;
  bool _oldestPageComplete = false;
  bool get _hasOlderMessages =>
      !_oldestPageComplete && (_messages.firstOrNull?.sequence ?? 0) > 1;
  GroupDraftMessage? _review;
  String? _selected, _next, _notice;
  int _quotaRetry = 0;
  String _availability = 'loading';
  AiSkillAvailability? _skill;
  int? _modelConfigRevision;
  String _groupName = '';
  int? _published;
  V2PostDraftInput? _savedDraftInput;
  bool _publicationUnconfirmed = false;
  bool _publicationRetryConfirmed = false;
  bool get _publicationNeedsConfirmation =>
      _publicationUnconfirmed && !_publicationRetryConfirmed;
  bool _allowed = false, _needsRefresh = false, _expired = false;
  bool _announcement = false;
  bool _deleteConfirm = false;
  _Phase? _phase;
  CancelToken? _current;
  String _preview = '';
  VoidCallback? _stopListening;

  @override
  void initState() {
    super.initState();
    _stopListening = ref.read(tokenStoreProvider).listenSessionChanges(_expire);
    _reload();
  }

  @override
  void didUpdateWidget(covariant AiGroupDraftScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.groupId == oldWidget.groupId && widget.slug == oldWidget.slug) {
      return;
    }
    _current?.cancel();
    _current = null;
    _phase = null;
    _preview = '';
    _clearScope();
    if (!_expired) {
      _notice = null;
      _reload();
    }
  }

  @override
  void dispose() {
    _stopListening?.call();
    _current?.cancel();
    _edited.dispose();
    _search.dispose();
    super.dispose();
  }

  void _clearReview() {
    _review = null;
    _savedDraftInput = null;
    _publicationUnconfirmed = false;
    _publicationRetryConfirmed = false;
    _deleteConfirm = false;
    _edited.clear();
    _announcement = false;
  }

  void _forgetConversation(String id) {
    _history = _history.where((item) => item.id != id).toList();
    _selected = null;
    _messages = [];
    _forwardOnly = false;
    _needsRefresh = false;
    _clearReview();
    _notice = 'conversationMissing';
  }

  void _clearScope() {
    _allowed = false;
    _groupName = '';
    _history = [];
    _messages = [];
    _forwardOnly = false;
    _explicitSkill = false;
    _search.clear();
    _selected = null;
    _next = null;
    _published = null;
    _needsRefresh = false;
    _availability = 'loading';
    _skill = null;
    _modelConfigRevision = null;
    _clearReview();
  }

  void _expire() {
    if (!mounted || _expired) return;
    _current?.cancel();
    setState(() {
      _expired = true;
      _phase = null;
      _current = null;
      _notice = 'sessionChanged';
      _clearScope();
    });
  }

  Future<void> _work(
    _Phase phase,
    Future<void> Function(
      AiGroupDraftApi api,
      CancelToken token,
      bool Function() valid,
    )
    action, {
    String? historyConversationId,
  }) async {
    if (_current != null || _expired) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = store.revision;
    final api = ref.read(aiGroupDraftApiProvider);
    final groups = ref.read(groupsApiProvider);
    final groupId = widget.groupId;
    final slug = widget.slug;
    final token = CancelToken();
    bool valid() =>
        mounted &&
        identical(_current, token) &&
        !_expired &&
        !token.isCancelled &&
        store.revision == revision &&
        widget.groupId == groupId &&
        widget.slug == slug &&
        identical(ref.read(groupsApiProvider), groups) &&
        identical(ref.read(tokenStoreProvider), store) &&
        identical(ref.read(aiGroupDraftApiProvider), api);
    setState(() {
      _current = token;
      _phase = phase;
      _notice = null;
    });
    try {
      await action(api, token, valid);
    } catch (error) {
      if (!valid()) return;
      final status = error is ApiException ? error.statusCode : null;
      setState(() {
        if (status == 404 &&
            historyConversationId != null &&
            _selected == historyConversationId) {
          _forgetConversation(historyConversationId);
          return;
        }
        if (status == 401 || status == 403) {
          _clearScope();
          _notice = 'forbidden';
          return;
        }
        if (phase == _Phase.saveDraft) {
          _notice = 'saveCloudFailed';
          return;
        }
        final retry = phase == _Phase.generate ? aiQuotaRetry(error) : null;
        if (retry != null) {
          _quotaRetry = retry;
          _notice = 'quota';
          return;
        }
        if (phase != _Phase.page) {
          _messages = [];
          _needsRefresh = true;
          if (phase != _Phase.publish && phase != _Phase.load) _clearReview();
        }
        _notice = phase == _Phase.publish && _publicationUnconfirmed
            ? 'publishFailed'
            : phase == _Phase.delete
            ? 'deleteFailed'
            : status == 409
            ? 'conflict'
            : status == 503
            ? 'unavailable'
            : 'requestFailed';
      });
    } finally {
      if (valid()) {
        setState(() {
          _phase = null;
          _preview = '';
          _current = null;
        });
      }
    }
  }

  Future<void> _pageHistory(
    AiGroupDraftApi api,
    CancelToken token,
    bool Function() valid,
    String? after,
  ) async {
    final page = await api.history(widget.groupId, after, token);
    if (!valid()) return;
    final entries = <String, GroupDraftConversation>{
      if (after != null)
        for (final item in _history) item.id: item,
      for (final item in page.items)
        if (item.purpose == 'group' && item.groupId == widget.groupId)
          item.id: item,
    };
    setState(() {
      _history = entries.values.toList();
      _next = page.next;
    });
  }

  Future<List<GroupDraftMessage>> _readForwardPage(
    AiGroupDraftApi api,
    CancelToken token,
    String id, {
    List<GroupDraftMessage> initial = const [],
    int before = 10000000000,
  }) async {
    final entries = [...initial];
    var after = entries.lastOrNull?.sequence ?? 0;
    while (!token.isCancelled) {
      final page = await api.messages(id, after, 50, token);
      entries.addAll(page.where((message) => message.sequence < before));
      if (entries.length > 50) entries.removeRange(0, entries.length - 50);
      final last = page.lastOrNull?.sequence ?? after;
      if (page.length < 50 || last >= before) return entries;
      after = last;
    }
    throw const FormatException('Cancelled group history');
  }

  Future<({List<GroupDraftMessage> messages, bool forwardOnly})> _readMessages(
    AiGroupDraftApi api,
    CancelToken token,
    String id,
  ) async {
    final entries = await api.messages(id, 0, 50, token, before: 10000000000);
    // Older servers may ignore before_sequence and return the first page.
    if (entries.length < 50 || entries.first.sequence != 1) {
      return (messages: entries, forwardOnly: false);
    }
    final messages = await _readForwardPage(api, token, id, initial: entries);
    return (messages: messages, forwardOnly: true);
  }

  Future<void> _loadOlder() async {
    final id = _selected;
    final first = _messages.firstOrNull?.sequence;
    if (!_allowed ||
        _needsRefresh ||
        id == null ||
        first == null ||
        !_hasOlderMessages) {
      return;
    }
    await _work(_Phase.page, (api, token, valid) async {
      final page = _forwardOnly
          ? await _readForwardPage(api, token, id, before: first)
          : await api.messages(id, 0, 50, token, before: first);
      if (valid()) {
        setState(() {
          _messages = [...page, ..._messages];
          _oldestPageComplete = page.length < 50;
        });
      }
    }, historyConversationId: id);
  }

  Future<void> _reload() => _work(_Phase.load, (api, token, valid) async {
    final previousReview = _review;
    setState(() {
      _publicationRetryConfirmed = false;
      _allowed = false;
      _availability = 'loading';
      _skill = null;
      _modelConfigRevision = null;
      _messages = [];
      _deleteConfirm = false;
    });
    final group = await ref.read(groupsApiProvider).getGroup(widget.slug);
    if (!valid()) return;
    if (group.groupId != widget.groupId || !canUseGroupDrafts(group)) {
      setState(() {
        _clearScope();
        _notice = 'forbidden';
      });
      return;
    }
    setState(() {
      _groupName = group.name;
    });
    await Future.wait([
      _pageHistory(api, token, valid, null),
      _readAvailability(token, valid),
    ]);
    if (!valid()) return;
    final id = _selected;
    var messages = <GroupDraftMessage>[];
    var forwardOnly = false;
    GroupDraftMessage? freshReview;
    if (id != null) {
      try {
        final recent = await _readMessages(api, token, id);
        messages = recent.messages;
        forwardOnly = recent.forwardOnly;
        if (!valid()) return;
        if (previousReview != null) {
          freshReview = messages
              .where((row) => row.id == previousReview.id)
              .firstOrNull;
          if (freshReview == null &&
              messages.isNotEmpty &&
              previousReview.sequence < messages.first.sequence) {
            final page = await api.messages(
              id,
              previousReview.sequence - 1,
              1,
              token,
            );
            freshReview = page.firstOrNull;
          }
        }
      } on ApiException catch (error) {
        if (!error.isNotFound) rethrow;
        messages = [];
        forwardOnly = false;
        if (valid()) setState(() => _forgetConversation(id));
      }
    }
    if (valid()) {
      setState(() {
        _allowed = true;
        _messages = messages;
        _oldestPageComplete = messages.length < 50;
        _forwardOnly = forwardOnly;
        _needsRefresh = false;
        if (previousReview != null && _selected != null) {
          final fresh = freshReview;
          if (fresh != null && _sameDraft(previousReview, fresh)) {
            _review = fresh;
            _notice = 'reviewRestored';
          } else {
            _clearReview();
            _notice = 'conflict';
          }
        }
      });
    }
  });

  Future<void> _readAvailability(
    CancelToken token,
    bool Function() valid,
  ) async {
    String state;
    AiSkillAvailability? skill;
    int? modelConfigRevision;
    try {
      final flags = await ref
          .read(aiWritingApiProvider)
          .availabilityWithCancel(token);
      state = flags.workflowStatus(forModeration: false);
      skill = flags.skills['group'];
      modelConfigRevision = flags.modelConfigRevision;
    } catch (_) {
      state = 'unknown';
    }
    if (valid()) {
      setState(() {
        _availability = state;
        _skill = skill;
        _modelConfigRevision = modelConfigRevision;
      });
    }
  }

  Future<void> _open(GroupDraftConversation item) {
    if (_selected == item.id) return _reload();
    return _work(_Phase.load, (api, token, valid) async {
      setState(() {
        _selected = item.id;
        _messages = [];
        _published = null;
        _clearReview();
      });
      final result = await _readMessages(api, token, item.id);
      if (valid()) {
        setState(() {
          _messages = result.messages;
          _oldestPageComplete = result.messages.length < 50;
          _forwardOnly = result.forwardOnly;
          _needsRefresh = false;
        });
      }
    }, historyConversationId: item.id);
  }

  void _newConversation() => setState(() {
    _selected = null;
    _messages = [];
    _notice = null;
    _published = null;
    _needsRefresh = false;
    _clearReview();
  });

  bool _sameDraft(GroupDraftMessage message, GroupDraftMessage current) {
    return current.id == message.id &&
        current.sequence == message.sequence &&
        current.role == 'assistant' &&
        current.content == message.content &&
        current.sources.isNotEmpty &&
        listEquals(current.sources, message.sources);
  }
}
