part of 'security_screen.dart';

abstract class _SecurityController extends ConsumerState<_SecurityScreenBody> {
  late AuthRepository _owner;
  late int _ownerRevision;
  final _setupPassword = TextEditingController();
  final _setupCode = TextEditingController();
  final _disablePassword = TextEditingController();
  final _disableCode = TextEditingController();
  final _email = TextEditingController();
  final _emailCode = TextEditingController();
  final _deletePassword = TextEditingController();
  final _deleteConfirmation = TextEditingController();

  bool _loading = false;
  bool _busy = false;
  bool? _twoFactorEnabled;
  String? _error;
  String? _twoFactorSecret;
  String? _qrUri;
  String? _emailVerificationId;
  String? _emailVerificationAccount;
  int? _emailVerificationRevision;
  int _emailOtpVersion = 0;
  final _emailOtpCooldown = OtpSendCooldown();
  int? _emailOtpPendingVersion;
  String _emailAccount = '';
  List<String> _recoveryCodes = const [];

  @override
  void initState() {
    super.initState();
    _owner = ref.read(authRepositoryProvider);
    _ownerRevision = _owner.sessionRevision;
    _email.addListener(_emailChanged);
    _loadStatus();
  }

  @override
  void dispose() {
    _emailOtpVersion++;
    _emailOtpCooldown.cancel();
    _email.removeListener(_emailChanged);
    _twoFactorSecret = null;
    _qrUri = null;
    _recoveryCodes = const [];
    _emailVerificationId = null;
    _emailVerificationAccount = null;
    _emailVerificationRevision = null;
    for (final controller in [
      _setupPassword,
      _setupCode,
      _disablePassword,
      _disableCode,
      _email,
      _emailCode,
      _deletePassword,
      _deleteConfirmation,
    ]) {
      controller.clear();
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _loadStatus() async {
    if (_loading || _busy || !_isSecurityCurrent(_owner, _ownerRevision)) {
      return;
    }
    final auth = ref.read(authRepositoryProvider),
        revision = ref.read(authRepositoryProvider).sessionRevision;
    setState(() {
      _loading = true;
      _error = null;
      _twoFactorEnabled = null;
      _twoFactorSecret = null;
      _qrUri = null;
      _recoveryCodes = const [];
    });
    try {
      final settings = await ref.read(usersRepositoryProvider).getSettings();
      if (!_isSecurityCurrent(auth, revision)) return;
      setState(() {
        _twoFactorEnabled = settings.twoFactorEnabled;
        _loading = false;
      });
    } catch (e) {
      if (!_isSecurityCurrent(auth, revision)) return;
      setState(() {
        _error = ErrorView.describe(context, e);
        _loading = false;
      });
    }
  }

  Future<void> _startSetup() async {
    if (_twoFactorEnabled != false ||
        _busy ||
        !_isSecurityCurrent(_owner, _ownerRevision)) {
      return;
    }
    final auth = ref.read(authRepositoryProvider),
        revision = ref.read(authRepositoryProvider).sessionRevision;
    final l10n = AppLocalizations.of(context);
    final password = trimAuthInput(_setupPassword.text);
    if (password.isEmpty) {
      setState(() => _error = l10n.t('account.security.password_required'));
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
      _twoFactorSecret = null;
      _qrUri = null;
      _setupCode.clear();
      _recoveryCodes = const [];
    });
    try {
      final data = await ref
          .read(usersRepositoryProvider)
          .setupTwoFactor(password: password);
      if (!_isSecurityCurrent(auth, revision)) return;
      setState(() {
        _twoFactorSecret = data.secret;
        _qrUri = data.otpauthUrl;
      });
    } catch (e) {
      if (!_isSecurityCurrent(auth, revision)) return;
      setState(() => _error = ErrorView.describe(context, e));
    } finally {
      if (_isSecurityCurrent(auth, revision)) setState(() => _busy = false);
    }
  }

  Future<void> _confirmSetup() async {
    if (_twoFactorEnabled != false ||
        _twoFactorSecret == null ||
        _busy ||
        !_isSecurityCurrent(_owner, _ownerRevision)) {
      return;
    }
    final auth = ref.read(authRepositoryProvider),
        revision = ref.read(authRepositoryProvider).sessionRevision;
    final code = trimAuthInput(_setupCode.text);
    if (code.isEmpty) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final data = await ref
          .read(usersRepositoryProvider)
          .confirmTwoFactor(code: code);
      if (!_isSecurityCurrent(auth, revision)) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('account.security.enabled'))),
      );
      setState(() {
        _twoFactorEnabled = data.enabled;
        _twoFactorSecret = null;
        _qrUri = null;
        _setupPassword.clear();
        _setupCode.clear();
        _recoveryCodes = data.recoveryCodes;
      });
    } catch (e) {
      if (!_isSecurityCurrent(auth, revision)) return;
      setState(() => _error = ErrorView.describe(context, e));
    } finally {
      if (_isSecurityCurrent(auth, revision)) setState(() => _busy = false);
    }
  }

  Future<void> _disable2fa() async {
    if (_twoFactorEnabled != true ||
        _busy ||
        !_isSecurityCurrent(_owner, _ownerRevision)) {
      return;
    }
    final auth = ref.read(authRepositoryProvider),
        revision = ref.read(authRepositoryProvider).sessionRevision;
    final l10n = AppLocalizations.of(context);
    final password = trimAuthInput(_disablePassword.text);
    final code = trimAuthInput(_disableCode.text);
    if (password.isEmpty || code.isEmpty) {
      setState(() => _error = l10n.t('account.security.disable_required'));
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(usersRepositoryProvider)
          .disableTwoFactor(password: password, code: code);
      if (!_isSecurityCurrent(auth, revision)) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('account.security.disabled'))),
      );
      setState(() {
        _twoFactorEnabled = false;
        _disablePassword.clear();
        _disableCode.clear();
        _recoveryCodes = const [];
      });
    } catch (e) {
      if (!_isSecurityCurrent(auth, revision)) return;
      setState(() => _error = ErrorView.describe(context, e));
    } finally {
      if (_isSecurityCurrent(auth, revision)) setState(() => _busy = false);
    }
  }

  bool _isSecurityCurrent(AuthRepository auth, int revision) =>
      mounted &&
      identical(_owner, auth) &&
      _ownerRevision == revision &&
      !auth.isSessionChanging &&
      identical(ref.read(authRepositoryProvider), auth) &&
      auth.sessionRevision == revision;

  void _emailChanged() {
    final account = trimAuthInput(_email.text);
    if (account == _emailAccount) return;
    _emailAccount = account;
    _invalidateEmailVerification();
  }

  void _invalidateEmailVerification() {
    _emailOtpVersion++;
    _emailOtpCooldown.cancel();
    _emailCode.clear();
    setState(() {
      _emailVerificationId = null;
      _emailVerificationAccount = null;
      _emailVerificationRevision = null;
      if (_emailOtpPendingVersion != null) _busy = false;
      _emailOtpPendingVersion = null;
    });
  }

  bool _isEmailOtpCurrent(
    int version,
    String account,
    AuthRepository auth,
    int revision,
  ) {
    return _isSecurityCurrent(auth, revision) &&
        version == _emailOtpVersion &&
        trimAuthInput(_email.text) == account &&
        identical(ref.read(authRepositoryProvider), auth) &&
        auth.sessionRevision == revision;
  }

  Future<void> _sendEmailOtp() async {
    if (_busy ||
        _emailOtpCooldown.remaining > 0 ||
        !_isSecurityCurrent(_owner, _ownerRevision)) {
      return;
    }
    final auth = ref.read(authRepositoryProvider),
        revision = ref.read(authRepositoryProvider).sessionRevision;
    final l10n = AppLocalizations.of(context);
    final email = trimAuthInput(_email.text);
    if (email.isEmpty) {
      setState(() => _error = l10n.t('account.security.email_required'));
      return;
    }
    if (!validNewEmail(email)) {
      setState(() => _error = l10n.t('auth.email_invalid'));
      return;
    }
    final previousId =
        _emailVerificationAccount == email &&
            _emailVerificationRevision == revision
        ? _emailVerificationId
        : null;
    final version = ++_emailOtpVersion;
    setState(() {
      _emailOtpPendingVersion = version;
      _busy = true;
      _error = null;
      _emailVerificationId = null;
      _emailVerificationAccount = null;
      _emailVerificationRevision = null;
    });
    try {
      final otp = await auth.requestOtp(
        account: email,
        purpose: 'change_email',
      );
      if (!_isEmailOtpCurrent(version, email, auth, revision)) return;
      if (otp.account != email || otp.verificationId.trim().isEmpty) {
        throw const FormatException('Invalid OTP response');
      }
      _emailCode.clear();
      setState(() {
        _emailOtpCooldown.start(
          otpSendCooldownSeconds,
          _refreshEmailOtpCooldown,
        );
        _emailVerificationId = otp.verificationId;
        _emailVerificationAccount = email;
        _emailVerificationRevision = revision;
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('auth.otp_sent'))));
    } catch (e) {
      if (!_isEmailOtpCurrent(version, email, auth, revision)) return;
      final retry = otpRetryDelay(e);
      if (retry == null) _emailCode.clear();
      setState(() {
        if (retry != null) {
          _emailOtpCooldown.start(retry, _refreshEmailOtpCooldown);
          _emailVerificationId = previousId;
          _emailVerificationAccount = previousId == null ? null : email;
          _emailVerificationRevision = previousId == null ? null : revision;
        }
        _error = ErrorView.describe(context, e);
      });
    } finally {
      if (mounted && _emailOtpPendingVersion == version) {
        setState(() {
          _emailOtpPendingVersion = null;
          _busy = false;
        });
      }
    }
  }

  void _refreshEmailOtpCooldown() {
    if (mounted) setState(() {});
  }

  Future<void> _changeEmail() async {
    if (_busy || !_isSecurityCurrent(_owner, _ownerRevision)) return;
    final auth = ref.read(authRepositoryProvider),
        sessionRevision = ref.read(authRepositoryProvider).sessionRevision;
    final l10n = AppLocalizations.of(context);
    final email = trimAuthInput(_email.text);
    final code = trimAuthInput(_emailCode.text);
    final verificationId = _emailVerificationId;
    final otpVersion = _emailOtpVersion;
    if (!validNewEmail(email)) {
      setState(() => _error = l10n.t('auth.email_invalid'));
      return;
    }
    if (email.isEmpty || code.isEmpty) {
      setState(() => _error = l10n.t('account.security.email_change_required'));
      return;
    }
    if (verificationId == null ||
        verificationId.isEmpty ||
        _emailVerificationAccount != email ||
        _emailVerificationRevision != sessionRevision ||
        !_isEmailOtpCurrent(otpVersion, email, auth, sessionRevision)) {
      setState(() => _error = l10n.t('auth.otp_required'));
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(usersRepositoryProvider)
          .changeEmail(
            newEmail: email,
            verificationId: verificationId,
            code: code,
          );
      if (!_isEmailOtpCurrent(otpVersion, email, auth, sessionRevision)) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('account.security.email_changed'))),
      );
      await _logoutAndReturnToLogin(auth, sessionRevision);
    } catch (e) {
      if (!_isEmailOtpCurrent(otpVersion, email, auth, sessionRevision)) return;
      setState(() => _error = ErrorView.describe(context, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _deleteAccount() async {
    if (_busy || !_isSecurityCurrent(_owner, _ownerRevision)) return;
    final auth = ref.read(authRepositoryProvider),
        sessionRevision = ref.read(authRepositoryProvider).sessionRevision;
    final l10n = AppLocalizations.of(context);
    final password = trimAuthInput(_deletePassword.text);
    final confirmation = trimAuthInput(_deleteConfirmation.text);
    if (password.isEmpty || confirmation.isEmpty) {
      setState(() => _error = l10n.t('account.security.delete_required'));
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(usersRepositoryProvider)
          .deleteAccount(password: password, confirmation: confirmation);
      if (!_isSecurityCurrent(auth, sessionRevision)) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('account.security.account_deleted'))),
      );
      final finish = widget.onSessionCleared;
      final receipt = await auth.clearAfterCredentialMutation(sessionRevision);
      if (receipt != null) finish(auth, receipt);
    } catch (e) {
      if (!_isSecurityCurrent(auth, sessionRevision)) return;
      setState(() => _error = ErrorView.describe(context, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _logoutAndReturnToLogin(
    AuthRepository repository,
    int expectedRevision,
  ) async {
    if (repository.sessionRevision != expectedRevision) return;
    final finish = widget.onSessionCleared;
    final receipt = await repository.logout();
    if (receipt != null) finish(repository, receipt);
  }
}
