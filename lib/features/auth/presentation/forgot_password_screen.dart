// 找回/重置密码页面，编排邮箱验证码发送、本地输入校验与密码重置后强制退出旧会话的流程。
// 内部通过 `_otpRevision` 维护邮箱变更与异步请求之间的版本一致性，避免修改邮箱后过期发码回执
// 或限流回调污染当前表单状态；重置完成后校验 `SessionClearReceipt` 再安全跳回登录页。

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

/// 忘记密码路由页面，引导用户通过邮箱 OTP 重置账号密码。
class ForgotPasswordScreen extends ConsumerStatefulWidget {
  /// 创建忘记密码页面组件。
  const ForgotPasswordScreen({super.key});

  @override
  ConsumerState<ForgotPasswordScreen> createState() =>
      _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends ConsumerState<ForgotPasswordScreen> {
  final _account = TextEditingController();
  final _otp = TextEditingController();
  final _password = TextEditingController();
  final _confirmPassword = TextEditingController();
  String? _verificationId;
  String? _verificationAccount;
  String _otpAccount = '';
  int _otpRevision = 0;
  final _otpCooldown = OtpSendCooldown();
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

  /// 用户重新编辑验证码时清除错误高亮态，避免干扰下一次输入。
  void _otpChanged() {
    if (_otpError && mounted) {
      setState(() => _otpError = false);
    }
  }

  /// 监听邮箱输入变化：一旦有效邮箱文本发生改变，立即作废旧核验流水 ID、递增版本号并取消重发冷却。
  void _accountChanged() {
    final account = trimAuthInput(_account.text);
    if (account == _otpAccount) return;
    _otpAccount = account;
    // 递增本地版本号，使尚未返回的旧发码/重置异步请求在回调时自动忽略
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
    _otp.removeListener(_otpChanged);
    _otp.dispose();
    _password.dispose();
    _confirmPassword.dispose();
    super.dispose();
  }

  /// 请求发送密码重置用途的邮箱验证码，并处理 429 限流冷却恢复及版本竞态丢弃。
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
    // 暂存当前邮箱此前有效的 verificationId：若本次重发命中 429 限流，仍可恢复供用户继续提交已有验证码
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
          .requestOtp(account: account, purpose: 'password_reset');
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
        // 仅在 429 限流时启动服务端建议冷却并还原旧核验 ID，避免覆盖用户手头刚收到的有效验证码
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

  /// 供 `OtpSendCooldown` 定时器每秒触发局部重绘。
  void _refreshOtpCooldown() {
    if (mounted) setState(() {});
  }

  /// 校验表单并提交密码重置请求；成功后核对会话清理回执有效性，随后重定向回登录页。
  Future<void> _reset() async {
    if (_busy) return;
    if (!validNewEmail(_account.text)) {
      setState(
        () => _error = AppLocalizations.of(context).t('auth.email_invalid'),
      );
      return;
    }
    final repository = ref.read(authRepositoryProvider);
    final sessionRevision = repository.sessionRevision;
    final l10n = AppLocalizations.of(context);
    final verificationId = _verificationId;
    final account = trimAuthInput(_account.text),
        code = trimAuthInput(_otp.text),
        password = trimAuthInput(_password.text);
    final revision = _otpRevision;
    // 要求必须先向当前邮箱发码并拿到匹配的 verificationId，否则高亮并抖动 OTP 槽位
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
    if (password != trimAuthInput(_confirmPassword.text)) {
      setState(() => _error = l10n.t('auth.password_mismatch'));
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
    try {
      final receipt = await repository.requestPasswordReset(
        email: account,
        verificationId: verificationId,
        code: code,
        newPassword: password,
      );
      // 若期间发生邮箱变更或新的登录会话抢占，放弃提示与路由跳转，防止打断新会话
      if (!mounted ||
          revision != _otpRevision ||
          !repository.isCurrentReceipt(receipt)) {
        return;
      }
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('auth.password_reset'))));
      context.go('/auth/login');
    } catch (e) {
      if (!mounted ||
          revision != _otpRevision ||
          repository.sessionRevision != sessionRevision) {
        return;
      }
      setState(() {
        _error = ErrorView.describe(context, e);
        _otpError = true;
        _otpShakeCount++;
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
      appBar: AppBar(title: Text(l10n.t('auth.forgot_password'))),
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
                        Icons.lock_reset_outlined,
                        size: 36,
                        color: theme.colorScheme.primary,
                      ),
                    ),
                    const SizedBox(height: 16),
                    Text(
                      l10n.t('auth.forgot_password'),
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
                        // 窄屏下将 OTP 输入槽与发码按钮纵向堆叠，防止按钮文字截断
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
                    if (_error != null) ...[
                      const SizedBox(height: 12),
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
                        onPressed: _busy ? null : _reset,
                        child: _busy
                            ? const SizedBox(
                                height: 18,
                                width: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : Text(l10n.t('auth.submit')),
                      ),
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
