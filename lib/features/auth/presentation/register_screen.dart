// 新用户注册页面，负责邮箱验证码发送、表单前置校验以及“先核验 OTP 再创建账号”的两段式注册提交流程。
// 通过 `_otpRevision` 追踪邮箱修改引发的验证码上下文失效，避免过期异步回执覆盖当前表单状态，
// 并区分 OTP 核验失败与账号注册失败，仅在前者失败时触发 `OtpSlotInput` 错误抖动提示。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/otp_slot_input.dart';
import '../../../core/utils/auth_input.dart';
import '../domain/otp_send_cooldown.dart';

/// 新用户注册路由页面，完成后引导用户跳转登录页进行身份认证。
class RegisterScreen extends ConsumerStatefulWidget {
  /// 创建注册页面组件。
  const RegisterScreen({super.key});

  @override
  ConsumerState<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends ConsumerState<RegisterScreen> {
  final _account = TextEditingController();
  final _username = TextEditingController();
  final _displayName = TextEditingController();
  final _password = TextEditingController();
  final _confirmPassword = TextEditingController();
  final _otp = TextEditingController();
  String? _verificationId;
  String? _verificationAccount;
  String _otpAccount = '';
  int _otpRevision = 0;
  final _otpCooldown = OtpSendCooldown();
  bool _agreeToTerms = false;
  bool _busy = false;
  bool _sending = false;
  bool _otpError = false;
  int _otpShakeCount = 0;
  String? _error;

  @override
  void initState() {
    super.initState();
    _account.addListener(_accountChanged);
    _otp.addListener(_otpChanged);
  }

  /// 用户修改验证码时清除 OTP 错误高亮态。
  void _otpChanged() {
    if (_otpError && mounted) {
      setState(() => _otpError = false);
    }
  }

  /// 监听邮箱输入变化：邮箱文本改动后递增 `_otpRevision` 作废飞行中请求，清空旧核验 ID 并重置冷却。
  void _accountChanged() {
    final account = trimAuthInput(_account.text);
    if (account == _otpAccount) return;
    _otpAccount = account;
    // 递增本地修订号，丢弃改动邮箱前尚未返回的发码或注册异步结果
    _otpRevision++;
    _otpCooldown.cancel();
    _otp.clear();
    setState(() {
      _verificationId = null;
      _verificationAccount = null;
      _sending = false;
      _otpError = false;
    });
  }

  @override
  void dispose() {
    _otpCooldown.cancel();
    _account.dispose();
    _username.dispose();
    _displayName.dispose();
    _password.dispose();
    _confirmPassword.dispose();
    _otp.removeListener(_otpChanged);
    _otp.dispose();
    super.dispose();
  }

  /// 请求发送注册用途的邮箱验证码，处理 429 限流冷却并在限流时尽量保留当前邮箱先前的有效 `verificationId`。
  Future<void> _sendOtp() async {
    if (_sending || _busy || _otpCooldown.remaining > 0) return;
    final account = trimAuthInput(_account.text);
    if (account.isEmpty) return;
    if (!validNewEmail(account)) {
      setState(
        () => _error = AppLocalizations.of(context).t('auth.email_invalid'),
      );
      return;
    }
    // 保留同邮箱上一次获取的核验 ID，以便触发 429 限流时用户仍可使用刚收到的旧验证码完成注册
    final previousId = _verificationAccount == account ? _verificationId : null;
    final revision = ++_otpRevision;
    setState(() {
      _sending = true;
      _verificationId = null;
      _verificationAccount = null;
      _otpError = false;
    });
    try {
      final otp = await ref
          .read(authRepositoryProvider)
          .requestOtp(account: account, purpose: 'register');
      if (!mounted || revision != _otpRevision) return;
      if (otp.account != account || otp.verificationId.trim().isEmpty) {
        throw const FormatException('Invalid OTP response');
      }
      _otp.clear();
      setState(() {
        _otpCooldown.start(otpSendCooldownSeconds, _refreshOtpCooldown);
        _verificationId = otp.verificationId;
        _verificationAccount = account;
      });
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('auth.otp_sent'))));
    } catch (e) {
      if (!mounted || revision != _otpRevision) return;
      final retry = otpRetryDelay(e);
      setState(() {
        if (retry != null) {
          _otpCooldown.start(retry, _refreshOtpCooldown);
          _verificationId = previousId;
          _verificationAccount = previousId == null ? null : account;
        }
        _error = ErrorView.describe(context, e);
      });
    } finally {
      if (mounted && revision == _otpRevision) setState(() => _sending = false);
    }
  }

  /// 供 `OtpSendCooldown` 定时器每秒触发倒计时文本重绘。
  void _refreshOtpCooldown() {
    if (mounted) setState(() {});
  }

  /// 执行本地表单校验并串联两段式服务端提交：先校验 OTP，再提交账号注册；注册成功后跳回登录页。
  Future<void> _register() async {
    if (_busy) return;
    final l10n = AppLocalizations.of(context);
    final verificationId = _verificationId;
    final account = trimAuthInput(_account.text),
        username = trimAuthInput(_username.text),
        displayName = trimAuthInput(_displayName.text);
    final password = trimAuthInput(_password.text),
        confirmPassword = trimAuthInput(_confirmPassword.text),
        code = trimAuthInput(_otp.text);
    final agreeToTerms = _agreeToTerms, revision = _otpRevision;
    if (!validNewEmail(account)) {
      setState(() => _error = l10n.t('auth.email_invalid'));
      return;
    }
    if (!validRegistrationName(username) ||
        !validRegistrationName(displayName)) {
      setState(() => _error = l10n.t('auth.name_too_short'));
      return;
    }
    if (verificationId == null ||
        verificationId.isEmpty ||
        _verificationAccount != account) {
      setState(() {
        _error = l10n.t('auth.otp_required');
        _otpError = true;
        _otpShakeCount++;
      });
      return;
    }
    if (password != confirmPassword) {
      setState(() => _error = l10n.t('auth.password_mismatch'));
      return;
    }
    if (!agreeToTerms) {
      setState(() => _error = l10n.t('auth.agree_terms_required'));
      return;
    }
    if (!validNewPassword(password)) {
      setState(() => _error = l10n.t('auth.password_too_short'));
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    // 标记是否已跨过 OTP 核验阶段，避免注册接口报错（如用户名冲突）时误将验证码槽位标红抖动
    var otpVerified = false;
    try {
      final verified = await ref
          .read(authRepositoryProvider)
          .verifyOtp(
            account: account,
            purpose: 'register',
            verificationId: verificationId,
            code: code,
          );
      if (!mounted || revision != _otpRevision) return;
      if (!verified.verified || verified.account != account) {
        throw const FormatException('Invalid OTP verification');
      }
      otpVerified = true;
      await ref
          .read(authRepositoryProvider)
          .register(
            email: account,
            username: username,
            displayName: displayName,
            password: password,
            confirmPassword: confirmPassword,
            verificationId: verificationId,
            agreeToTerms: agreeToTerms,
          );
      if (!mounted || revision != _otpRevision) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('auth.registered'))));
      context.go('/auth/login');
    } catch (e) {
      if (!mounted || revision != _otpRevision) return;
      setState(() {
        _error = ErrorView.describe(context, e);
        if (!otpVerified) {
          _otpError = true;
          _otpShakeCount++;
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('auth.register'))),
      body: LayoutBuilder(
        builder: (context, constraints) {
          final width = constraints.maxWidth < 440.0
              ? constraints.maxWidth
              : 440.0;
          return Center(
            child: SizedBox(
              width: width,
              child: SingleChildScrollView(
                padding: const EdgeInsets.symmetric(
                  horizontal: 28,
                  vertical: 24,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Container(
                      width: 72,
                      height: 72,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: theme.colorScheme.primary.withValues(
                          alpha: 0.12,
                        ),
                        borderRadius: BorderRadius.circular(20),
                      ),
                      child: Icon(
                        Icons.person_add_alt_1,
                        size: 36,
                        color: theme.colorScheme.primary,
                      ),
                    ),
                    const SizedBox(height: 16),
                    Text(
                      l10n.t('auth.register'),
                      style: theme.textTheme.headlineSmall?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                      textAlign: TextAlign.center,
                    ),
                    const SizedBox(height: 24),
                    TextField(
                      controller: _account,
                      decoration: InputDecoration(
                        labelText: l10n.t('auth.account'),
                        prefixIcon: const Icon(Icons.alternate_email),
                      ),
                    ),
                    const SizedBox(height: 12),
                    LayoutBuilder(
                      builder: (context, constraints) {
                        final reduced = AppMotion.reduced(context);
                        final otpField = OtpSlotInput(
                          controller: _otp,
                          labelText: l10n.t('auth.otp'),
                          hasError: _otpError,
                          errorShakeKey: _otpShakeCount,
                        );
                        final sendButton = ConstrainedBox(
                          constraints: const BoxConstraints(
                            minWidth: 124,
                            minHeight: 48,
                          ),
                          child: OutlinedButton(
                            onPressed: _sending || _otpCooldown.remaining > 0
                                ? null
                                : _sendOtp,
                            child: AnimatedSwitcher(
                              duration: reduced
                                  ? Duration.zero
                                  : AppMotion.fast,
                              child: _sending
                                  ? const SizedBox(
                                      key: ValueKey('sending'),
                                      height: 16,
                                      width: 16,
                                      child: CircularProgressIndicator(
                                        strokeWidth: 2,
                                      ),
                                    )
                                  : Text(
                                      _otpCooldown.remaining > 0
                                          ? l10n
                                                .t('auth.otp_retry_seconds')
                                                .replaceAll(
                                                  '{seconds}',
                                                  _otpCooldown.remaining
                                                      .toString(),
                                                )
                                          : l10n.t('auth.send_otp'),
                                      key: ValueKey(
                                        _otpCooldown.remaining > 0
                                            ? 'cooldown-${_otpCooldown.remaining}'
                                            : 'idle',
                                      ),
                                      style: const TextStyle(
                                        fontFeatures: [
                                          FontFeature.tabularFigures(),
                                        ],
                                      ),
                                    ),
                            ),
                          ),
                        );
                        // 窄屏下将 OTP 输入槽与发码按钮纵向堆叠，保证触控目标与倒计时文案完整展示
                        if (constraints.maxWidth < 360) {
                          return Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              otpField,
                              const SizedBox(height: 12),
                              sendButton,
                            ],
                          );
                        }
                        return Row(
                          crossAxisAlignment: CrossAxisAlignment.end,
                          children: [
                            Expanded(child: otpField),
                            const SizedBox(width: 12),
                            sendButton,
                          ],
                        );
                      },
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _username,
                      decoration: InputDecoration(
                        labelText: l10n.t('auth.username'),
                        prefixIcon: const Icon(Icons.person_outline),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _displayName,
                      decoration: InputDecoration(
                        labelText: l10n.t('auth.display_name'),
                        prefixIcon: const Icon(Icons.badge_outlined),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _password,
                      obscureText: true,
                      decoration: InputDecoration(
                        labelText: l10n.t('auth.password'),
                        prefixIcon: const Icon(Icons.lock_outline),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _confirmPassword,
                      obscureText: true,
                      decoration: InputDecoration(
                        labelText: l10n.t('auth.confirm_password'),
                        prefixIcon: const Icon(Icons.lock_reset_outlined),
                      ),
                    ),
                    const SizedBox(height: 8),
                    CheckboxListTile(
                      contentPadding: EdgeInsets.zero,
                      value: _agreeToTerms,
                      onChanged: (value) {
                        setState(() => _agreeToTerms = value ?? false);
                      },
                      title: Text(l10n.t('auth.agree_terms')),
                      controlAffinity: ListTileControlAffinity.leading,
                    ),
                    if (_error != null) ...[
                      const SizedBox(height: 8),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                        decoration: BoxDecoration(
                          color: theme.colorScheme.error.withValues(alpha: 0.1),
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: Row(
                          children: [
                            Icon(
                              Icons.error_outline,
                              size: 18,
                              color: theme.colorScheme.error,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                _error!,
                                style: TextStyle(
                                  color: theme.colorScheme.error,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                    const SizedBox(height: 20),
                    SizedBox(
                      height: 48,
                      child: FilledButton(
                        onPressed: _busy ? null : _register,
                        child: _busy
                            ? const SizedBox(
                                height: 18,
                                width: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : Text(l10n.t('auth.register')),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Text(
                          l10n.t('auth.have_account'),
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                        TextButton(
                          onPressed: () => context.go('/auth/login'),
                          child: Text(l10n.t('auth.login')),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}
