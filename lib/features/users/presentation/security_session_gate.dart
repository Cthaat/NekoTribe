part of 'security_screen.dart';

class _SecuritySessionGateState extends ConsumerState<SecurityScreen> {
  late AuthRepository _owner;
  late int _ownerRevision;
  AuthRepository? _observed;
  VoidCallback? _stopObserving;
  bool _expired = false;

  @override
  void initState() {
    super.initState();
    _owner = ref.read(authRepositoryProvider);
    _ownerRevision = _owner.sessionRevision;
    _expired = _owner.isSessionChanging;
    _observe(_owner);
  }

  void _observe(AuthRepository auth) {
    if (identical(_observed, auth)) return;
    _stopObserving?.call();
    _observed = auth;
    _stopObserving = auth.listenSessionChanges(() {
      if (!mounted) return;
      setState(() {
        if (!identical(auth, _owner) ||
            auth.sessionRevision != _ownerRevision ||
            auth.isSessionChanging) {
          _expired = true;
        }
      });
    });
  }

  void _reopen() {
    final auth = ref.read(authRepositoryProvider);
    if (auth.isSessionChanging) return;
    setState(() {
      _owner = auth;
      _ownerRevision = auth.sessionRevision;
      _expired = false;
    });
  }

  @override
  void dispose() {
    _stopObserving?.call();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final auth = ref.watch(authRepositoryProvider);
    _observe(auth);
    if (!identical(auth, _owner) ||
        auth.sessionRevision != _ownerRevision ||
        auth.isSessionChanging) {
      _expired = true;
    }
    if (!_expired) {
      return _SecurityScreenBody(onSessionCleared: _finishSessionClear);
    }
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('account.security.title'))),
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(l10n.t('account.security.session_changed')),
            const SizedBox(height: 12),
            FilledButton(
              onPressed: auth.isSessionChanging ? null : _reopen,
              child: Text(l10n.t('account.security.reopen')),
            ),
          ],
        ),
      ),
    );
  }

  void _finishSessionClear(AuthRepository auth, SessionClearReceipt receipt) {
    if (!mounted ||
        !identical(ref.read(authRepositoryProvider), auth) ||
        !auth.isCurrentReceipt(receipt)) {
      return;
    }
    context.go('/auth/login');
  }
}
