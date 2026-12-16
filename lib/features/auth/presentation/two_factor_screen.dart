// 双因素认证（2FA）核验页面，承接密码、Passkey 或 GitHub 登录返回 `V2TwoFactorRequired` 后的第二步验证。
// 提交动态口令或恢复码并通过 `AuthRepository.completeTwoFactor` 持久化令牌与可信设备凭证后，
// 负责刷新全局登录态、连接实时消息通道并恢复登录前携带的群组邀请或群帖深链路由。

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../core/utils/group_invite.dart';
import '../../../core/utils/group_post_link.dart';

/// 双因素认证输入页，绑定服务端下发的单次 2FA 挑战 ID 与待恢复的登录后目标路由上下文。
class TwoFactorScreen extends ConsumerStatefulWidget {
  /// 构造双因素认证页面，`challengeId` 与 `account` 由登录页通过路由 `extra` 传入。
  const TwoFactorScreen({
    super.key,
    required this.challengeId,
    required this.account,
    this.inviteCode,
    this.groupPostLink,
  });

  /// 服务端颁发的 2FA 挑战唯一标识。
  final String challengeId;

  /// 当前正在完成验证的展示账号名。
  final String account;

  /// 登录前透传的群组邀请码（可选，优先级高于 `groupPostLink`）。
  final String? inviteCode;

  /// 登录前透传的群帖直达链接（可选）。
  final GroupPostLink? groupPostLink;

  @override
  ConsumerState<TwoFactorScreen> createState() => _TwoFactorScreenState();
}

class _TwoFactorScreenState extends ConsumerState<TwoFactorScreen> {
  final _code = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  /// 提交 2FA 验证码完成登录，验证通过后激活会话状态、建立实时连接并按深链优先级跳转。
  Future<void> _submit() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(authRepositoryProvider)
          .completeTwoFactor(
            challengeId: widget.challengeId,
            code: _code.text.trim(),
          );
      if (!mounted) return;
      // 仓库层已落盘令牌与可信设备 Cookie，此处通知全局登录态并启动 WebSocket 实时订阅
      ref.read(authSessionProvider.notifier).markLoggedIn();
      unawaited(ref.read(realtimeServiceProvider).connect());
      final link = widget.groupPostLink;
      // 按“群组邀请链接 > 群帖直达链接 > 默认信息流”优先级恢复登录后目标页
      context.go(
        groupInviteLocation(widget.inviteCode) ??
            (link == null ? '/feed' : groupPostLocation(link)),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = ErrorView.describe(context, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('auth.two_factor_code'))),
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
                  mainAxisSize: MainAxisSize.min,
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
                        Icons.shield_outlined,
                        size: 36,
                        color: theme.colorScheme.primary,
                      ),
                    ),
                    const SizedBox(height: 16),
                    Text(
                      l10n.t('auth.two_factor_code'),
                      style: theme.textTheme.headlineSmall?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                      textAlign: TextAlign.center,
                    ),
                    const SizedBox(height: 6),
                    Text(
                      widget.account,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                      textAlign: TextAlign.center,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 24),
                    TextField(
                      controller: _code,
                      keyboardType: TextInputType.number,
                      textAlign: TextAlign.center,
                      style: theme.textTheme.titleLarge?.copyWith(
                        letterSpacing: 8,
                      ),
                      decoration: InputDecoration(
                        labelText: l10n.t('auth.two_factor_code'),
                        prefixIcon: const Icon(Icons.pin_outlined),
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
                        onPressed: _busy ? null : _submit,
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
