// 账号安全设置页面：提供双因素认证（2FA 启用/停用与恢复码）、通行密钥管理、GitHub 绑定、
// 邮箱换绑（带 OTP 冷却与版本防串态）以及永久注销账号等高敏操作。
// 通过外层 `_SecuritySessionGateState` 锁定初始会话版本，一旦会话切换即卸载表单并清空内存中的敏感凭证。

import 'package:flutter/material.dart';
import '../../../core/utils/auth_input.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../auth/data/auth_repository.dart';
import '../../auth/domain/otp_send_cooldown.dart';
import 'github_account_card.dart';
import 'passkey_management_card.dart';

/// 账号安全设置入口页面，外层包裹会话隔离闸门以保护敏感安全操作不被跨会话复用。
class SecurityScreen extends ConsumerStatefulWidget {
  const SecurityScreen({super.key});

  @override
  ConsumerState<SecurityScreen> createState() => _SecuritySessionGateState();
}

/// 会话隔离闸门状态：监听 `AuthRepository` 实例及 `sessionRevision`。
/// 一旦发生登出、切号或会话切换，立即置位 `_expired` 卸载内层安全表单并要求用户显式重新打开。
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

  /// 订阅最新认证仓库的会话变更回调；若仓库实例或会话版本偏离初始绑定则标记页面失效。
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

  /// 在当前会话稳定后，将闸门重新绑定到新的会话版本并重新挂载安全表单。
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
    // 同步检查 provider 重建或会话版本跳变，确保同帧即拦截过期界面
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

  /// 在换绑邮箱登出或注销清会话完成后，凭 `SessionClearReceipt` 确认回执仍有效再跳转登录页。
  void _finishSessionClear(AuthRepository auth, SessionClearReceipt receipt) {
    if (!mounted ||
        !identical(ref.read(authRepositoryProvider), auth) ||
        !auth.isCurrentReceipt(receipt)) {
      return;
    }
    context.go('/auth/login');
  }
}

/// 账号安全设置主体组件，由会话闸门控制挂载周期，会话变化时随卸载自动清理表单状态。
class _SecurityScreenBody extends ConsumerStatefulWidget {
  const _SecurityScreenBody({required this.onSessionCleared});
  final void Function(AuthRepository auth, SessionClearReceipt receipt)
  onSessionCleared;
  @override
  ConsumerState<_SecurityScreenBody> createState() => _SecurityScreenState();
}

/// 账号安全主体状态机，管理 2FA 生命周期、邮箱 OTP 校验流与账号注销流程。
class _SecurityScreenState extends ConsumerState<_SecurityScreenBody> {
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
  // 邮箱换绑 OTP 绑定上下文：将 verificationId 与具体邮箱地址、会话版本及递增版本号强绑定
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

  /// 卸载时主动递增 OTP 版本、停止倒计时，并清空所有敏感密钥、恢复码与密码输入框内存。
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

  /// 拉取当前账号的 2FA 启用状态，并重置临时密钥与恢复码展示。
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

  /// 第一步开启 2FA：校验当前密码后向后端申请 TOTP 密钥与 `otpauth://` URI。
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

  /// 第二步确认开启 2FA：提交验证器生成的动态码，成功后清理临时密钥并展示一次性恢复码。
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

  /// 停用双因素认证：校验当前密码与动态码（或恢复码），成功后清空已展示的恢复码。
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

  /// 校验敏感安全操作上下文是否仍归属于初始挂载的认证仓库与稳定会话版本。
  bool _isSecurityCurrent(AuthRepository auth, int revision) =>
      mounted &&
      identical(_owner, auth) &&
      _ownerRevision == revision &&
      !auth.isSessionChanging &&
      identical(ref.read(authRepositoryProvider), auth) &&
      auth.sessionRevision == revision;

  /// 监听新邮箱输入框变更；一旦规范化后的地址改变，立即作废旧邮箱对应的验证码上下文。
  void _emailChanged() {
    final account = trimAuthInput(_email.text);
    if (account == _emailAccount) return;
    _emailAccount = account;
    _invalidateEmailVerification();
  }

  /// 作废当前邮箱验证码会话：递增版本号使在途 OTP 请求失效，并清空验证码输入与冷却计时器。
  void _invalidateEmailVerification() {
    _emailOtpVersion++;
    _emailOtpCooldown.cancel();
    _emailCode.clear();
    setState(() {
      _emailVerificationId = null;
      _emailVerificationAccount = null;
      _emailVerificationRevision = null;
      // 若此时正有发送 OTP 的在途请求，同步解除 `_busy` 避免按钮卡死
      if (_emailOtpPendingVersion != null) _busy = false;
      _emailOtpPendingVersion = null;
    });
  }

  /// 校验指定 OTP 批次是否仍匹配当前安全上下文、版本号以及输入框中的邮箱地址。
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

  /// 向新邮箱请求 `change_email` 用途的一次性验证码，并维护发送冷却与限流重试状态。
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
    // 保留同邮箱同会话下已下发的 `verificationId`，若本次因限流被拒可恢复供用户继续提交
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
      // 防御响应邮箱与请求不一致或缺失校验 ID 的异常响应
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
      // 非限流类错误清空已填验证码；命中限流时启动服务端建议的冷却时间并恢复既有 `previousId`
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

  /// 冷却秒数每秒递减时触发界面重绘。
  void _refreshEmailOtpCooldown() {
    if (mounted) setState(() {});
  }

  /// 提交邮箱换绑请求；成功后执行登出并引导用户使用新邮箱重新登录。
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
    // 严格核验 verificationId、绑定邮箱与会话版本，杜绝拿旧邮箱验证码换绑新邮箱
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

  /// 提交永久注销账号请求；成功后按当前会话版本清理本地凭证并跳转登录页。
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
      // 凭证已被服务端吊销，调用 `clearAfterCredentialMutation` 仅做本地清理并取回执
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

  /// 校验会话版本未变后调用登出，并通过外层闸门回执回调安全跳转至登录页。
  Future<void> _logoutAndReturnToLogin(
    AuthRepository repository,
    int expectedRevision,
  ) async {
    if (repository.sessionRevision != expectedRevision) return;
    final finish = widget.onSessionCleared;
    final receipt = await repository.logout();
    if (receipt != null) finish(repository, receipt);
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final displayedRecoveryCodes = _recoveryCodes;
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('account.security.title'))),
      body: _loading
          ? const LoadingView()
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: ListView(
                  padding: const EdgeInsets.all(16),
                  children: [
                    if (_error != null) ...[
                      _ErrorBanner(message: _error!),
                      const SizedBox(height: 12),
                    ],
                    _TwoFactorStatusCard(
                      enabled: _twoFactorEnabled,
                      onReload: _busy ? null : _loadStatus,
                    ),
                    const SizedBox(height: 16),
                    if (_twoFactorEnabled == true)
                      _DisableTwoFactorForm(
                        password: _disablePassword,
                        code: _disableCode,
                        busy: _busy,
                        onSubmit: _disable2fa,
                      )
                    else if (_twoFactorEnabled == false)
                      _SetupTwoFactorForm(
                        password: _setupPassword,
                        code: _setupCode,
                        busy: _busy,
                        secret: _twoFactorSecret,
                        qrUri: _qrUri,
                        onStart: _startSetup,
                        onConfirm: _confirmSetup,
                      ),
                    if (_recoveryCodes.isNotEmpty) ...[
                      const SizedBox(height: 24),
                      _RecoveryCodesCard(
                        codes: displayedRecoveryCodes,
                        isCurrent: () =>
                            _isSecurityCurrent(_owner, _ownerRevision) &&
                            !_loading &&
                            !_busy &&
                            _twoFactorEnabled == true &&
                            identical(_recoveryCodes, displayedRecoveryCodes),
                      ),
                    ],
                    const SizedBox(height: 24),
                    PasskeyManagementCard(
                      repository: _owner,
                      isCurrent: () =>
                          _isSecurityCurrent(_owner, _ownerRevision),
                    ),
                    const SizedBox(height: 8),
                    GitHubAccountCard(
                      repository: _owner,
                      isCurrent: () =>
                          _isSecurityCurrent(_owner, _ownerRevision),
                    ),
                    const SizedBox(height: 24),
                    _SectionLabel(
                      text: l10n.t('account.security.change_email_title'),
                    ),
                    const SizedBox(height: 8),
                    _EmailChangeForm(
                      email: _email,
                      code: _emailCode,
                      busy: _busy,
                      sendCooldown: _emailOtpCooldown.remaining,
                      hasVerificationId: _emailVerificationId != null,
                      onSendCode: _sendEmailOtp,
                      onSubmit: _changeEmail,
                    ),
                    const SizedBox(height: 24),
                    _SectionLabel(
                      text: l10n.t('account.security.delete_account_title'),
                      color: theme.colorScheme.error,
                    ),
                    const SizedBox(height: 8),
                    _DeleteAccountForm(
                      password: _deletePassword,
                      confirmation: _deleteConfirmation,
                      busy: _busy,
                      onSubmit: _deleteAccount,
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}

/// 安全页分组标题标签，支持危险操作区覆盖为错误警示色。
class _SectionLabel extends StatelessWidget {
  const _SectionLabel({required this.text, this.color});
  final String text;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Text(
      text,
      style: theme.textTheme.labelMedium?.copyWith(
        color: color ?? theme.colorScheme.onSurfaceVariant,
        fontWeight: FontWeight.w600,
      ),
    );
  }
}

/// 顶部内联错误提示横幅，集中展示校验或接口失败信息。
class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.message});
  final String message;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: theme.colorScheme.error.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          Icon(Icons.error_outline, size: 18, color: theme.colorScheme.error),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              message,
              style: TextStyle(color: theme.colorScheme.error),
            ),
          ),
        ],
      ),
    );
  }
}

/// 双因素认证当前状态总览卡片（开启/关闭/未知），提供手动刷新按钮。
class _TwoFactorStatusCard extends StatelessWidget {
  const _TwoFactorStatusCard({required this.enabled, required this.onReload});
  final bool? enabled;
  final VoidCallback? onReload;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final tint = enabled == true
        ? theme.colorScheme.primary
        : theme.colorScheme.tertiary;
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: tint.withValues(alpha: 0.06),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: tint.withValues(alpha: 0.2)),
      ),
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: tint.withValues(alpha: 0.15),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Icon(
              enabled == true ? Icons.verified_user : Icons.shield_outlined,
              color: tint,
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  l10n.t('account.security.setup_2fa'),
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  enabled == null
                      ? l10n.t('account.security.status_unknown')
                      : enabled == true
                      ? l10n.t('account.security.two_factor_enabled')
                      : l10n.t('account.security.two_factor_disabled'),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
          IconButton(
            key: const Key('security-reload-status'),
            onPressed: onReload,
            tooltip: l10n.t('account.security.reload_status'),
            icon: const Icon(Icons.refresh),
          ),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(
              color: tint.withValues(alpha: 0.15),
              borderRadius: BorderRadius.circular(999),
            ),
            child: Text(
              enabled == null
                  ? l10n.t('account.security.status_unknown_short')
                  : enabled == true
                  ? l10n.t('account.security.status_on')
                  : l10n.t('account.security.status_off'),
              style: theme.textTheme.labelSmall?.copyWith(
                color: tint,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// 2FA 启用后一次性展示的恢复码卡片，支持单项选择与一键复制全部恢复码。
class _RecoveryCodesCard extends StatelessWidget {
  const _RecoveryCodesCard({required this.codes, required this.isCurrent});
  final List<String> codes;
  final bool Function() isCurrent;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: theme.cardTheme.color,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: theme.dividerColor),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                Icons.vpn_key_outlined,
                size: 18,
                color: theme.colorScheme.primary,
              ),
              const SizedBox(width: 8),
              Text(
                l10n.t('account.security.recovery_codes'),
                style: theme.textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w700,
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            l10n.t('account.security.recovery_codes_hint'),
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: codes
                .map(
                  (code) => Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.primary.withValues(alpha: 0.08),
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(
                        color: theme.colorScheme.primary.withValues(alpha: 0.2),
                      ),
                    ),
                    child: SelectableText(
                      code,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        fontFeatures: const [FontFeature.tabularFigures()],
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                )
                .toList(growable: false),
          ),
          const SizedBox(height: 12),
          Align(
            alignment: Alignment.centerRight,
            child: OutlinedButton.icon(
              onPressed: () async {
                // 复制前后均校验上下文有效性，防止切号或恢复码刷新后把旧码写入剪贴板或误弹提示
                if (!context.mounted || !isCurrent()) return;
                await Clipboard.setData(ClipboardData(text: codes.join('\n')));
                if (!context.mounted || !isCurrent()) return;
                ScaffoldMessenger.of(context).showSnackBar(
                  SnackBar(
                    content: Text(
                      l10n.t('account.security.recovery_codes_copied'),
                    ),
                  ),
                );
              },
              icon: const Icon(Icons.copy_all_outlined, size: 16),
              label: Text(l10n.t('account.security.recovery_codes_copy_all')),
            ),
          ),
        ],
      ),
    );
  }
}

/// 安全页通用表单外框卡片，统一圆角与边框视觉。
class _FormCard extends StatelessWidget {
  const _FormCard({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: theme.cardTheme.color,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: theme.dividerColor),
      ),
      child: child,
    );
  }
}

/// 启用双因素认证的两阶段表单：先验密获取密钥/URI，再提交 TOTP 动态码完成绑定。
class _SetupTwoFactorForm extends StatelessWidget {
  const _SetupTwoFactorForm({
    required this.password,
    required this.code,
    required this.busy,
    required this.secret,
    required this.qrUri,
    required this.onStart,
    required this.onConfirm,
  });

  final TextEditingController password;
  final TextEditingController code;
  final bool busy;
  final String? secret;
  final String? qrUri;
  final VoidCallback onStart;
  final VoidCallback onConfirm;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return _FormCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          TextField(
            controller: password,
            obscureText: true,
            decoration: InputDecoration(
              labelText: l10n.t('account.security.current_password'),
              prefixIcon: const Icon(Icons.lock_outline),
            ),
          ),
          const SizedBox(height: 12),
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: busy ? null : onStart,
              icon: const Icon(Icons.key_outlined),
              label: Text(l10n.t('account.security.start_2fa')),
            ),
          ),
          if (secret != null) ...[
            const SizedBox(height: 20),
            Divider(height: 1, color: theme.dividerColor),
            const SizedBox(height: 16),
            Text(
              l10n.t('account.security.setup_secret'),
              style: theme.textTheme.bodyMedium?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerHighest.withValues(
                  alpha: 0.5,
                ),
                borderRadius: BorderRadius.circular(8),
              ),
              child: SelectableText(
                secret!,
                style: theme.textTheme.bodyMedium?.copyWith(
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ),
            if (qrUri != null) ...[
              const SizedBox(height: 8),
              SelectableText(
                'URI: $qrUri',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
            const SizedBox(height: 16),
            TextField(
              controller: code,
              keyboardType: TextInputType.number,
              decoration: InputDecoration(
                labelText: l10n.t('account.security.enter_code'),
                prefixIcon: const Icon(Icons.pin_outlined),
              ),
              onSubmitted: (_) => onConfirm(),
            ),
            const SizedBox(height: 12),
            SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                onPressed: busy ? null : onConfirm,
                icon: const Icon(Icons.check_circle_outline),
                label: Text(l10n.t('common.confirm')),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// 停用双因素认证表单：要求输入当前密码以及动态码或备用恢复码。
class _DisableTwoFactorForm extends StatelessWidget {
  const _DisableTwoFactorForm({
    required this.password,
    required this.code,
    required this.busy,
    required this.onSubmit,
  });

  final TextEditingController password;
  final TextEditingController code;
  final bool busy;
  final VoidCallback onSubmit;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return _FormCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          TextField(
            controller: password,
            obscureText: true,
            decoration: InputDecoration(
              labelText: l10n.t('account.security.current_password'),
              prefixIcon: const Icon(Icons.lock_outline),
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: code,
            decoration: InputDecoration(
              labelText: l10n.t('account.security.code_or_recovery'),
              prefixIcon: const Icon(Icons.pin_outlined),
            ),
            onSubmitted: (_) => onSubmit(),
          ),
          const SizedBox(height: 12),
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: busy ? null : onSubmit,
              icon: const Icon(Icons.shield_outlined),
              label: Text(l10n.t('account.security.disable_2fa')),
            ),
          ),
        ],
      ),
    );
  }
}

/// 邮箱换绑表单：包含新邮箱输入、OTP 验证码输入、带倒计时的发送按钮及重新登录提示。
class _EmailChangeForm extends StatelessWidget {
  const _EmailChangeForm({
    required this.email,
    required this.code,
    required this.busy,
    required this.sendCooldown,
    required this.hasVerificationId,
    required this.onSendCode,
    required this.onSubmit,
  });

  final TextEditingController email;
  final TextEditingController code;
  final bool busy;
  final int sendCooldown;
  final bool hasVerificationId;
  final VoidCallback onSendCode;
  final VoidCallback onSubmit;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return _FormCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            l10n.t('account.security.change_email_hint'),
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('security-email-field'),
            controller: email,
            keyboardType: TextInputType.emailAddress,
            decoration: InputDecoration(
              labelText: l10n.t('account.security.new_email'),
              prefixIcon: const Icon(Icons.alternate_email),
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('security-email-code'),
            controller: code,
            keyboardType: TextInputType.number,
            decoration: InputDecoration(
              labelText: l10n.t('auth.otp'),
              prefixIcon: const Icon(Icons.pin_outlined),
              helperText: hasVerificationId
                  ? l10n.t('account.security.email_code_sent')
                  : null,
            ),
            onSubmitted: (_) => onSubmit(),
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: busy || sendCooldown > 0 ? null : onSendCode,
                  icon: const Icon(Icons.mark_email_read_outlined),
                  label: Text(
                    sendCooldown > 0
                        ? l10n
                              .t('auth.otp_retry_seconds')
                              .replaceAll('{seconds}', sendCooldown.toString())
                        : l10n.t('auth.send_otp'),
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: FilledButton.icon(
                  onPressed: busy ? null : onSubmit,
                  icon: const Icon(Icons.save_outlined),
                  label: Text(l10n.t('account.security.change_email')),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Icon(
                Icons.info_outline,
                size: 14,
                color: theme.colorScheme.onSurfaceVariant,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  l10n.t('account.security.email_relogin_hint'),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// 危险操作区账号注销表单：要求二次输入密码与确认文案，使用错误色高亮警示。
class _DeleteAccountForm extends StatelessWidget {
  const _DeleteAccountForm({
    required this.password,
    required this.confirmation,
    required this.busy,
    required this.onSubmit,
  });

  final TextEditingController password;
  final TextEditingController confirmation;
  final bool busy;
  final VoidCallback onSubmit;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final colorScheme = theme.colorScheme;
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: colorScheme.error.withValues(alpha: 0.04),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colorScheme.error.withValues(alpha: 0.3)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(
                Icons.warning_amber_rounded,
                size: 18,
                color: colorScheme.error,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  l10n.t('account.security.delete_account_hint'),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: colorScheme.error,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('security-delete-password'),
            controller: password,
            obscureText: true,
            decoration: InputDecoration(
              labelText: l10n.t('account.security.current_password'),
              prefixIcon: const Icon(Icons.lock_outline),
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('security-delete-confirmation'),
            controller: confirmation,
            decoration: InputDecoration(
              labelText: l10n.t('account.security.delete_confirmation'),
              prefixIcon: const Icon(Icons.text_fields),
            ),
            onSubmitted: (_) => onSubmit(),
          ),
          const SizedBox(height: 12),
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: busy ? null : onSubmit,
              style: FilledButton.styleFrom(
                backgroundColor: colorScheme.error,
                foregroundColor: colorScheme.onError,
              ),
              icon: const Icon(Icons.delete_forever_outlined),
              label: Text(l10n.t('account.security.delete_account')),
            ),
          ),
        ],
      ),
    );
  }
}
