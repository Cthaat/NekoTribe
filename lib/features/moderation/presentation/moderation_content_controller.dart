part of 'moderation_screen.dart';

abstract class _ContentController extends ConsumerState<_ContentTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _owner;
  late final void Function() _unsubscribe;
  final _searchController = TextEditingController();
  bool _expired = false;
  int _request = 0;
  String? _keyword;
  String _status = 'pending';
  String _priority = 'all';
  String _reason = 'all';
  String _dateRange = 'all';
  String _sort = 'newest';
  List<V2ModerationContentItem> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;
  final _selectedPosts = <int>{};
  bool _applying = false;
  int? _reviewerId;
  bool _readingReviewer = false;
  ({String action, String note}) _bulkDraft = (action: 'flag', note: '');

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _auth = ref.read(authRepositoryProvider);
    _api = ref.read(moderationApiProvider);
    _owner = _auth.sessionRevision;
    _expired = _auth.isSessionChanging;
    _unsubscribe = _auth.listenSessionChanges(() {
      if (mounted &&
          (_auth.sessionRevision != _owner || _auth.isSessionChanging)) {
        _expire();
      }
    });
    _load();
  }

  @override
  void dispose() {
    _unsubscribe();
    _searchController.dispose();
    super.dispose();
  }

  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _owner;

  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _selectedPosts.clear();
      _reviewerId = null;
      _bulkDraft = (action: 'flag', note: '');
      _searchController.clear();
    });
  }

  Future<PagedResult<V2ModerationContentItem>> _readPage(int page) {
    return _api.content(
      status: _status,
      priority: _priority == 'all' ? null : _priority,
      reason: _reason == 'all' ? null : _reason,
      keyword: _keyword,
      dateRange: _dateRange,
      sort: _sort,
      page: page,
    );
  }

  Future<void> _readReviewerIfAssigned() async {
    if (!_current ||
        _reviewerId != null ||
        _readingReviewer ||
        !_items.any((item) => item.assignedTo != null)) {
      return;
    }
    _readingReviewer = true;
    try {
      final reviewer = await ref.read(usersRepositoryProvider).getCurrentUser();
      if (_current && reviewer.userId > 0) {
        setState(() => _reviewerId = reviewer.userId);
      }
    } catch (_) {
      // The queue can still be reviewed. A later refresh can retry the profile.
    } finally {
      _readingReviewer = false;
    }
  }

  Future<void> _load() async {
    if (!_current) return;
    final request = ++_request;
    final keyword = _searchController.text.trim();
    _keyword = keyword.isEmpty ? null : keyword;
    setState(() {
      _loading = true;
      _error = null;
      _selectedPosts.clear();
      _bulkDraft = (action: 'flag', note: '');
      _page = 1;
      _hasNext = false;
    });
    try {
      final page = await _readPage(1);
      if (!_current || request != _request) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
      await _readReviewerIfAssigned();
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  Future<void> _loadMore() async {
    if (!_current || _loadingMore || !_hasNext || _loading) return;
    final request = _request;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await _readPage(next);
      if (!_current || request != _request) return;
      setState(() {
        _items = [..._items, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
      await _readReviewerIfAssigned();
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _resolveBulk() async {
    if (!_current || _loading || _applying || _selectedPosts.isEmpty) return;
    final request = _request;
    final ids = _selectedPosts.toList();
    final l10n = AppLocalizations.of(context);
    var (action: action, note: note) = _bulkDraft;
    final decision = await showDialog<({String action, String note})>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, update) {
          final noteTooLong = utf8.encode(note.trim()).length > 1000;
          return AlertDialog(
            title: Text(l10n.t('moderation.bulk.title')),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text('${l10n.t('moderation.bulk.selected')} ${ids.length}'),
                  DropdownButtonFormField<String>(
                    initialValue: action,
                    decoration: InputDecoration(
                      labelText: l10n.t('moderation.bulk.action'),
                    ),
                    items: [
                      for (final item in [
                        'approve',
                        'reject',
                        'flag',
                        'remove',
                        'restore',
                      ])
                        DropdownMenuItem(
                          value: item,
                          child: Text(l10n.t('moderation.bulk.$item')),
                        ),
                    ],
                    onChanged: (value) {
                      if (value != null) update(() => action = value);
                    },
                  ),
                  TextFormField(
                    initialValue: note,
                    maxLines: 3,
                    decoration: InputDecoration(
                      labelText: l10n.t('moderation.bulk.note'),
                      errorText: noteTooLong
                          ? l10n.t('moderation.bulk.note_too_long')
                          : null,
                    ),
                    onChanged: (value) => update(() => note = value),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: noteTooLong
                    ? null
                    : () => Navigator.of(
                        dialogContext,
                      ).pop((action: action, note: note.trim())),
                child: Text(l10n.t('common.confirm')),
              ),
            ],
          );
        },
      ),
    );
    if (decision == null || !_current || request != _request || _applying) {
      return;
    }
    setState(() {
      _applying = true;
      _bulkDraft = decision;
    });
    try {
      final count = await _api.bulkAction(
        postIds: ids,
        action: decision.action,
        note: decision.note.isEmpty ? null : decision.note,
      );
      if (!_current) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('${l10n.t('moderation.bulk.processed')} $count'),
        ),
      );
      await _load();
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_current) setState(() => _applying = false);
    }
  }

  Future<void> _resolve(V2ModerationContentItem item, String action) async {
    if (!_current || _applying || !_items.contains(item)) return;
    final assignment = action == 'claim' || action == 'release';
    if (assignment) {
      if (item.status != 'pending' && item.status != 'flagged') return;
      if (action == 'claim' && item.assignedTo != null) return;
      if (action == 'release' &&
          (_reviewerId == null || item.assignedTo?.userId != _reviewerId)) {
        return;
      }
    }
    String? note;
    if (action == 'reject') {
      final l10n = AppLocalizations.of(context);
      var draft = '';
      note = await showDialog<String>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.t('moderation.users.reason_note')),
          content: TextField(
            key: const Key('moderation-rejection-note'),
            maxLines: 3,
            onChanged: (value) => draft = value,
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.of(context).pop(draft.trim()),
              child: Text(l10n.t('common.confirm')),
            ),
          ],
        ),
      );
      if (note == null || !_current || _applying || !_items.contains(item)) {
        return;
      }
    }
    setState(() => _applying = true);
    try {
      await _api.resolveContent(
        postId: item.postId,
        action: action,
        note: note,
      );
      if (!_current) return;
      if (assignment) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(l10n.t('moderation.assignment.${action}_done')),
          ),
        );
        await _load();
        return;
      }
      setState(() {
        _items.removeWhere((x) => x.caseId == item.caseId);
        _selectedPosts.remove(item.postId);
      });
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      if (assignment && e is ApiException && e.statusCode == 409) await _load();
    } finally {
      if (_current) setState(() => _applying = false);
    }
  }
}
