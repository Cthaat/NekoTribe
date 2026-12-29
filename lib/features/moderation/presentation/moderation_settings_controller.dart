part of 'moderation_screen.dart';

abstract class _SettingsController extends ConsumerState<_SettingsTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _revision;
  late final void Function() _unsubscribe;
  List<V2ModerationSetting> _items = [];
  Map<String, String> _previous = {};
  int _fieldVersion = 0;
  bool _loading = true;
  bool _saving = false;
  bool _expired = false;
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
      _previous = {};
    });
  }

  void _replace(List<V2ModerationSetting> settings) {
    _items = settings;
    _previous = {for (final item in settings) item.key: item.value};
    _fieldVersion++;
  }

  Future<void> _load() async {
    if (!_current || _saving) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final settings = await _api.settings();
      if (!_current) return;
      setState(() {
        _replace(settings);
        _loading = false;
      });
    } catch (e) {
      if (!_current) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  bool _boolValue(String value) {
    return value == 'true' || value == '1';
  }

  String _settingText(
    AppLocalizations l10n,
    V2ModerationSetting item,
    String field,
  ) {
    final key = 'moderation.settings.definitions.${item.key}.$field';
    final text = l10n.t(key);
    if (text != key) return text;
    if (field == 'label') {
      return item.label.isEmpty ? item.key : item.label;
    }
    return item.description;
  }

  void _setValue(V2ModerationSetting setting, String value) {
    setState(() {
      _items = _items
          .map(
            (item) =>
                item.key == setting.key ? item.copyWith(value: value) : item,
          )
          .toList(growable: false);
    });
  }

  Future<void> _save() async {
    if (!_current || _loading || _saving) return;
    final changes = _items
        .where((item) => _previous[item.key] != item.value)
        .map((item) => {'key': item.key, 'value': item.value})
        .toList(growable: false);
    if (changes.isEmpty) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _saving = true);
    try {
      final updated = await _api.updateSettings({'settings': changes});
      if (!_current) return;
      setState(() => _replace(updated));
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('moderation.settings.saved'))),
      );
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_current) setState(() => _saving = false);
    }
  }
}
