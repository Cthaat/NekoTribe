part of 'moderation_screen.dart';

abstract class _UsersController extends ConsumerState<_UsersTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _revision;
  late final void Function() _unsubscribe;
  bool _expired = false;
  int _request = 0;
  String? _search;
  String _status = 'all';
  String _sort = 'newest';
  final _keywordController = TextEditingController();
  List<V2ModerationUserItem> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _auth = ref.read(authRepositoryProvider);
    _api = ref.read(moderationApiProvider);
    _revision = _auth.sessionRevision;
    _expired = _auth.isSessionChanging;
    _unsubscribe = _auth.listenSessionChanges(() {
      if (mounted &&
          (_auth.sessionRevision != _revision || _auth.isSessionChanging)) {
        _expire();
      }
    });
    _load();
  }

  @override
  void dispose() {
    _unsubscribe();
    _keywordController.dispose();
    super.dispose();
  }

  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _revision;

  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _keywordController.clear();
    });
  }

  Future<void> _load() async {
    if (!_current) return;
    final request = ++_request;
    final search = _keywordController.text.trim();
    _search = search.isEmpty ? null : search;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
    });
    try {
      final page = await _api.users(
        status: _status == 'all' ? null : _status,
        sort: _sort,
        keyword: _search,
      );
      if (!_current || request != _request) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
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
      final page = await _api.users(
        status: _status == 'all' ? null : _status,
        sort: _sort,
        keyword: _search,
        page: next,
      );
      if (!_current || request != _request) return;
      setState(() {
        _items = [..._items, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _moderateUser(V2ModerationUserItem user, String action) async {
    if (!_current) return;
    final reason = TextEditingController();
    final duration = TextEditingController();
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('${_actionLabel(l10n, action)} @${user.username}'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: reason,
                minLines: 2,
                maxLines: 4,
                decoration: InputDecoration(
                  labelText: l10n.t('moderation.users.reason_note'),
                ),
              ),
              if (action == 'ban' || action == 'mute') ...[
                const SizedBox(height: 12),
                TextField(
                  controller: duration,
                  keyboardType: TextInputType.number,
                  decoration: InputDecoration(
                    labelText: l10n.t('moderation.users.duration_hours'),
                    hintText: l10n.t('moderation.users.duration_default'),
                  ),
                ),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(l10n.t('common.confirm')),
          ),
        ],
      ),
    );
    final reasonText = reason.text.trim();
    final rawDuration = duration.text.trim();
    final durationHours = RegExp(r'^[0-9]+$').hasMatch(rawDuration)
        ? int.tryParse(rawDuration)
        : null;
    reason.dispose();
    duration.dispose();
    if (confirmed != true || !_current) return;
    if ((action == 'ban' || action == 'mute') &&
        rawDuration.isNotEmpty &&
        (durationHours == null || durationHours < (action == 'mute' ? 1 : 0))) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('moderation.users.duration_invalid'))),
      );
      return;
    }

    try {
      await _api.restrictUser(
        userId: user.userId,
        action: action,
        reason: action == 'note' || reasonText.isEmpty ? null : reasonText,
        note: reasonText.isEmpty ? null : reasonText,
        durationHours: action == 'ban' || action == 'mute'
            ? durationHours
            : null,
      );
      await _load();
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }
}
