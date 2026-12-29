part of 'moderation_screen.dart';

abstract class _AppealsController extends ConsumerState<_AppealsTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _revision;
  late final VoidCallback _unsubscribe;
  List<V2ModerationAppeal> _items = [];
  String _status = 'pending';
  bool _loading = false;
  bool _hasNext = false;
  bool _expired = false;
  bool _deciding = false;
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
    super.dispose();
  }

  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _error = null;
    });
  }

  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _revision;

  Future<void> _load({bool more = false}) async {
    if (!_current || _loading || (more && !_hasNext)) return;
    setState(() {
      _loading = true;
      _error = null;
      if (!more) _items = [];
    });
    final next = more ? _page + 1 : 1;
    try {
      final page = await _api.appeals(status: _status, page: next);
      if (!_current) return;
      setState(() {
        _items = more ? [..._items, ...page.items] : page.items;
        _page = next;
        _hasNext = page.hasNext;
      });
    } catch (e) {
      if (!_current) return;
      if (more) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      } else {
        setState(() => _error = e);
      }
    } finally {
      if (_current) setState(() => _loading = false);
    }
  }

  Future<void> _decide(V2ModerationAppeal appeal, String status) async {
    if (!_current ||
        _deciding ||
        _loading ||
        appeal.appealStatus != 'pending' ||
        !_items.contains(appeal)) {
      return;
    }
    final l10n = AppLocalizations.of(context);
    setState(() => _deciding = true);
    var reply = '';
    try {
      final result = await showDialog<String>(
        context: context,
        builder: (dialog) => StatefulBuilder(
          builder: (_, updateDialog) {
            final tooLong = utf8.encode(reply).length > 2000;
            return AlertDialog(
              title: Text(
                l10n.t(
                  status == 'approved'
                      ? 'moderation.appeals.approve'
                      : 'moderation.appeals.reject',
                ),
              ),
              content: TextField(
                onChanged: (value) => updateDialog(() => reply = value.trim()),
                maxLines: 3,
                decoration: InputDecoration(
                  labelText: l10n.t('moderation.appeals.response_hint'),
                  errorText: tooLong
                      ? l10n.t('moderation.appeals.reply_too_long')
                      : null,
                ),
              ),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(dialog),
                  child: Text(l10n.t('common.cancel')),
                ),
                FilledButton(
                  onPressed: tooLong
                      ? null
                      : () => Navigator.pop(dialog, reply),
                  child: Text(l10n.t('common.confirm')),
                ),
              ],
            );
          },
        ),
      );
      if (!_current || result == null) return;
      await _api.updateAppeal(
        appealId: appeal.appealId,
        status: status,
        response: result,
      );
      if (_current) await _load();
    } catch (e) {
      if (!_current) return;
      final handled =
          e is ApiException && (e.statusCode == 409 || e.code == 40901);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            handled
                ? l10n.t('moderation.appeals.handled')
                : ErrorView.describe(context, e),
          ),
        ),
      );
      if (handled) await _load();
    } finally {
      if (_current) setState(() => _deciding = false);
    }
  }
}
