part of 'ai_writing_screen.dart';

abstract class _AiSessionController extends ConsumerState<AiWritingScreen> {
  final _input = TextEditingController();
  final _search = TextEditingController();
  double _topControlsHeight = 0;
  double _composerHeight = 148;
  String _titleDraft = '';
  _WritingMode _writingMode = _WritingMode.draft;
  DiscussionReview? _discussion;
  String? _conversation;
  AiKnowledgeScope _knowledgeScope = AiKnowledgeScope.public;
  int? _scopeGroupId;
  String? _scopeGroupName;
  int? get _knowledgeGroupId =>
      widget.knowledge && _knowledgeScope == AiKnowledgeScope.group
      ? _scopeGroupId
      : null;
  bool get _scopeReady =>
      _knowledgeScope != AiKnowledgeScope.group || _scopeGroupId != null;
  List<AiWritingMessage> _messages = [];
  bool _forwardOnly = false;
  bool _oldestPageComplete = false;
  bool get _hasOlderMessages =>
      !_oldestPageComplete && (_messages.firstOrNull?.sequence ?? 0) > 1;
  bool _busy = false;
  bool _needsRefresh = false;
  bool _savedReplyPending = false;
  String? _notice;
  int _quotaRetry = 0;
  int _groupCitationRequest = 0;
  bool _expired = false;
  bool _explicitSkill = false;
  CancelToken? _generation;
  String? _copiedMessageId;
  Timer? _copyFeedbackTimer;
  String _preview = '';
  VoidCallback? _stopListening;
  Route<Object?>? _dialog;
  AppLifecycleListener? _lifecycle;
  String? _openingLink;
  bool _suspended = false;
  bool _foreground = true;
  bool get _active => mounted && !_expired && !_suspended;

  Future<void> _restoreConversation(String id);
  Future<bool> _reconcile({bool generate = false});

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopListening = store.listenSessionChanges(_expire);
    final id = widget.initialConversationId;
    final discussion = widget.discussion;
    final draft = widget.composerDraft;
    if (!_expired && !widget.knowledge && id == null && draft != null) {
      _input.text = draft;
      if (draft.trim().isNotEmpty) _writingMode = _WritingMode.polish;
    } else if (!_expired &&
        !widget.knowledge &&
        id == null &&
        discussion != null) {
      _discussion = discussion;
      _input.text = discussion.text;
      _writingMode = _WritingMode.summary;
    }
    if (widget.knowledge && !_expired) {
      _lifecycle = AppLifecycleListener(onStateChange: _lifecycleChanged);
      final state = WidgetsBinding.instance.lifecycleState;
      if (state == AppLifecycleState.hidden ||
          state == AppLifecycleState.paused) {
        _foreground = false;
        _openingLink = id;
        _suspended = id != null;
      }
    }
    if (id != null && !_suspended) _restoreConversation(id);
  }

  void _lifecycleChanged(AppLifecycleState state) {
    if (!mounted || _expired) return;
    if (state == AppLifecycleState.resumed) {
      _foreground = true;
      _resumeIfReady();
      return;
    }
    if (state != AppLifecycleState.hidden &&
        state != AppLifecycleState.paused &&
        state != AppLifecycleState.detached) {
      return;
    }
    _foreground = false;
    if (_suspended ||
        (_knowledgeScope != AiKnowledgeScope.group && _openingLink == null)) {
      return;
    }
    setState(() {
      _suspended = true;
      _groupCitationRequest++;
      _messages = [];
      _preview = '';
      _notice = null;
      _copiedMessageId = null;
      _needsRefresh = _conversation != null;
      _forwardOnly = false;
      _oldestPageComplete = false;
    });
    _copyFeedbackTimer?.cancel();
    _generation?.cancel();
    _dismissDialog();
  }

  // Leave _active false until the pre-background operation has discarded its
  // result. A resume can arrive while a history request is still in flight.
  void _finishOperation() {
    if (!mounted || _expired) return;
    setState(() => _busy = false);
    _resumeIfReady();
  }

  void _resumeIfReady() {
    if (!_suspended || !_foreground || _busy || !mounted || _expired) return;
    if (ref.read(tokenStoreProvider).isSessionChanging) {
      _expire();
      return;
    }
    setState(() => _suspended = false);
    final link = _openingLink;
    if (link != null) {
      unawaited(_restoreConversation(link));
    } else if (_conversation != null && _knowledgeGroupId != null) {
      unawaited(_reconcile());
    }
  }

  void _dismissDialog() {
    final dialog = _dialog;
    _dialog = null;
    if (dialog != null) {
      scheduleMicrotask(() {
        if (dialog.isActive) dialog.navigator?.removeRoute(dialog);
      });
    }
  }

  void _expire() {
    if (!mounted || _expired) return;
    _openingLink = null;
    _suspended = false;
    _generation?.cancel();
    _dismissDialog();
    _input.clear();
    _search.clear();
    setState(() {
      _expired = true;
      _discussion = null;
      _explicitSkill = false;
      _conversation = null;
      _titleDraft = '';
      _messages = [];
      _notice = null;
    });
  }

  Future<T?> _showScopedDialog<T>({required WidgetBuilder builder}) async {
    if (!_active || _dialog != null) return null;
    final navigator = Navigator.of(context, rootNavigator: true);
    final route = DialogRoute<T>(
      context: context,
      builder: builder,
      themes: InheritedTheme.capture(from: context, to: navigator.context),
    );
    _dialog = route;
    try {
      return await navigator.push(route);
    } finally {
      if (identical(_dialog, route)) _dialog = null;
    }
  }

  void _openTerms(AiKnowledgeCitation source, String title) {
    final version = source.version;
    if (!_active || _dialog != null || version == null) return;
    final document = readModerationRule((
      id: source.id,
      version: version,
    ), bundle: DefaultAssetBundle.of(context));
    _showScopedDialog<void>(
      builder: (_) => PublicTermsDialog(title: title, document: document),
    );
  }

  bool _generationEnabled(AsyncValue<AiAvailability> availability) {
    if (availability.isLoading || availability.hasError) return false;
    final flags = availability.asData?.value;
    return (widget.knowledge ? flags?.knowledge : flags?.writing) == true &&
        (widget.knowledge
                ? flags?.inference?.knowledge
                : flags?.inference?.writing) !=
            false;
  }

  @override
  void dispose() {
    _lifecycle?.dispose();
    _copyFeedbackTimer?.cancel();
    _generation?.cancel();
    _stopListening?.call();
    _dismissDialog();
    _input.dispose();
    _search.dispose();
    super.dispose();
  }

  void _clearGroupHistory() {
    _resetKnowledgeScope(
      AiKnowledgeScope.group,
      notice: 'ai.writing.conversation_missing',
    );
  }

  bool _forgetMissing(String? id, Object error, {String? submitted}) {
    if (!_active || error is! ApiException) return false;
    if (_knowledgeGroupId != null &&
        _conversation == id &&
        (error.isForbidden || error.isNotFound)) {
      if (_input.text.isEmpty && submitted != null) _input.text = submitted;
      _clearGroupHistory();
      return true;
    }
    if (id == null || !error.isNotFound) {
      return false;
    }
    final linked = _conversation == id || widget.initialConversationId == id;
    if (_conversation == id && _input.text.isEmpty && submitted != null) {
      _input.text = submitted;
    }
    setState(() {
      if (_conversation == id) {
        _conversation = null;
        _messages = [];
        _needsRefresh = false;
        _savedReplyPending = false;
      }
      _notice = 'ai.writing.conversation_missing';
    });
    if (linked) _updateLocation(null);
    return true;
  }

  void _setKnowledgeScope(AiKnowledgeScope scope, [V2Group? group]) {
    if (!_active ||
        _busy ||
        (_knowledgeScope == scope && _scopeGroupId == group?.groupId)) {
      return;
    }
    _resetKnowledgeScope(scope, group: group);
  }

  void _resetKnowledgeScope(
    AiKnowledgeScope scope, {
    V2Group? group,
    String? notice,
  }) {
    _search.clear();
    setState(() {
      _groupCitationRequest++;
      _knowledgeScope = scope;
      _scopeGroupId = group?.groupId;
      _scopeGroupName = group?.name;
      _conversation = null;
      _titleDraft = '';
      _messages = [];
      _forwardOnly = false;
      _oldestPageComplete = false;
      _needsRefresh = false;
      _savedReplyPending = false;
      _notice = notice;
    });
    _updateLocation(null);
  }

  bool _updateLocation(String? id) {
    if (!_active ||
        widget.discussion != null ||
        widget.composerDraft != null ||
        ModalRoute.of(context)?.isCurrent == false) {
      return false;
    }
    final router = GoRouter.maybeOf(context);
    if (router == null) return false;
    final safe = id == null ? null : validAiConversationLinkId(id);
    if (id != null && safe == null) return false;
    final path = widget.knowledge ? '/ai/knowledge' : '/ai/writing';
    final top = router.routerDelegate.currentConfiguration.lastOrNull;
    final pending = router.routeInformationProvider.value.uri;
    // On native pushes the reported URI can still be the page below this one.
    final linked =
        (pending.path == path
            ? pending.queryParametersAll['conversation']
            : null) ??
        (top is ImperativeRouteMatch
            ? top.matches.uri.queryParametersAll['conversation']
            : null);
    if (safe == null
        ? linked == null
        : linked?.length == 1 && linked?.first == safe) {
      return false;
    }
    final location = Uri(
      path: path,
      queryParameters: safe == null ? null : {'conversation': safe},
    );
    if (id == _conversation) widget.onCurrentConversationLink?.call(safe);
    Router.neglect(context, () {
      if (top is ImperativeRouteMatch) {
        unawaited(router.replace<void>(location.toString()));
      } else {
        router.go(location.toString());
      }
    });
    return true;
  }
}
