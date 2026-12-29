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

part 'security_session_gate.dart';
part 'security_controller.dart';
part 'security_two_factor.dart';
part 'security_account_forms.dart';

class SecurityScreen extends ConsumerStatefulWidget {
  const SecurityScreen({super.key});

  @override
  ConsumerState<SecurityScreen> createState() => _SecuritySessionGateState();
}

class _SecurityScreenBody extends ConsumerStatefulWidget {
  const _SecurityScreenBody({required this.onSessionCleared});
  final void Function(AuthRepository auth, SessionClearReceipt receipt)
  onSessionCleared;
  @override
  ConsumerState<_SecurityScreenBody> createState() => _SecurityScreenState();
}

class _SecurityScreenState extends _SecurityController {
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
