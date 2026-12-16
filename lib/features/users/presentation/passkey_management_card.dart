// 安全设置页中的 Passkey（通行密钥）凭据管理卡片。
// 展开折叠项时懒加载当前账号的 Passkey 列表，结合 `passkeyClientProvider` 探测设备能力，
// 提供带名称长度校验的 Passkey 注册以及二次确认移除流程，并以 `isCurrent` 拦截跨会话回写。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../auth/data/auth_repository.dart';
import '../../auth/domain/passkey_models.dart';
import '../../auth/presentation/passkey_feedback.dart';

/// Passkey 凭据查看、注册与删除折叠卡片。
class PasskeyManagementCard extends ConsumerStatefulWidget {
  const PasskeyManagementCard({
    super.key,
    required this.repository,
    required this.isCurrent,
  });

  /// 父页面锁定的认证仓库实例。
  final AuthRepository repository;

  /// 父页面注入的会话有效性判定回调。
  final bool Function() isCurrent;

  @override
  ConsumerState<PasskeyManagementCard> createState() =>
      _PasskeyManagementCardState();
}

/// `PasskeyManagementCard` 状态类，维护凭据缓存、互斥请求锁与错误提示。
class _PasskeyManagementCardState extends ConsumerState<PasskeyManagementCard> {
  List<PasskeyCredential>? _credentials;
  bool _busy = false;
  String? _error;

  /// 联合判断组件挂载状态与父级会话归属。
  bool _isCurrent() => mounted && widget.isCurrent();

  /// 串行执行返回最新凭据集合的操作，统一管理忙碌态、错误映射与过期结果丢弃。
  Future<void> _run(Future<List<PasskeyCredential>> Function() action) async {
    if (_busy || !_isCurrent()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final credentials = await action();
      if (_isCurrent()) setState(() => _credentials = credentials);
    } catch (error) {
      if (_isCurrent()) {
        setState(() => _error = passkeyError(context, error));
      }
    } finally {
      if (_isCurrent()) setState(() => _busy = false);
    }
  }

  /// 收集凭据名称并调用平台 WebAuthn / Passkey 接口注册新密钥，成功后置顶合入本地列表。
  Future<void> _add() async {
    if (_busy || !_isCurrent()) return;
    final l10n = AppLocalizations.of(context);
    var name = '';
    final label = await showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) {
          // 按 Unicode 码点计数限制标签长度，与服务端校验口径一致。
          final tooLong = name.trim().runes.length > 80;
          return AlertDialog(
            title: Text(l10n.t('passkeys.add')),
            content: TextField(
              autofocus: true,
              maxLength: 80,
              onChanged: (value) => setDialogState(() => name = value),
              decoration: InputDecoration(
                labelText: l10n.t('passkeys.name'),
                hintText: 'Passkey',
                errorText: tooLong ? l10n.t('passkeys.name_too_long') : null,
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: tooLong
                    ? null
                    : () => Navigator.pop(context, name.trim()),
                child: Text(l10n.t('passkeys.add')),
              ),
            ],
          );
        },
      ),
    );
    if (label == null || !_isCurrent()) return;
    final client = ref.read(passkeyClientProvider);
    if (!client.isSupported) return;
    await _run(() async {
      final credential = await widget.repository.registerPasskey(
        create: client.create,
        label: label,
        isActive: _isCurrent,
      );
      // 将新注册凭据置顶并按 `id` 去重，避免重复渲染。
      return [
        credential,
        ...?_credentials?.where((entry) => entry.id != credential.id),
      ];
    });
  }

  /// 弹出二次确认后删除指定 Passkey，并在本地缓存中剔除对应条目。
  Future<void> _remove(PasskeyCredential credential) async {
    if (_busy || !_isCurrent()) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(l10n.t('passkeys.remove')),
        content: Text(credential.label),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(l10n.t('passkeys.remove')),
          ),
        ],
      ),
    );
    if (confirmed != true || !_isCurrent()) return;
    await _run(() async {
      await widget.repository.removePasskey(credential.id);
      return [...?_credentials?.where((entry) => entry.id != credential.id)];
    });
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final dates = MaterialLocalizations.of(context);
    final supportsPasskeys = ref.watch(passkeyClientProvider).isSupported;
    final credentials = _credentials;
    return Card(
      child: ExpansionTile(
        leading: const Icon(Icons.key_outlined),
        title: Text(l10n.t('passkeys.title')),
        onExpansionChanged: (open) {
          // 仅在展开面板时懒加载通行密钥列表，减少安全页初始请求开销。
          if (open) {
            _run(widget.repository.listPasskeys);
          }
        },
        expandedCrossAxisAlignment: CrossAxisAlignment.start,
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
        children: [
          if (_busy) const LinearProgressIndicator(),
          if (_error != null)
            Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          if (credentials == null && _error != null)
            TextButton(
              onPressed: _busy
                  ? null
                  : () => _run(widget.repository.listPasskeys),
              child: Text(l10n.t('common.retry')),
            ),
          if (credentials != null) ...[
            if (credentials.isEmpty) Text(l10n.t('passkeys.empty')),
            for (final credential in credentials)
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(credential.label),
                subtitle: Text(
                  [
                    '${l10n.t('passkeys.created')} ${dates.formatShortDate(credential.createdAt.toLocal())}',
                    if (credential.lastUsedAt case final lastUsed?)
                      '${l10n.t('passkeys.last_used')} ${dates.formatShortDate(lastUsed.toLocal())}',
                  ].join('\n'),
                ),
                trailing: IconButton(
                  tooltip: l10n.t('passkeys.remove'),
                  onPressed: _busy ? null : () => _remove(credential),
                  icon: const Icon(Icons.delete_outline),
                ),
              ),
            if (supportsPasskeys)
              OutlinedButton(
                onPressed: _busy ? null : _add,
                child: Text(l10n.t('passkeys.add')),
              )
            else
              Text(l10n.t('passkeys.device_unavailable')),
          ],
        ],
      ),
    );
  }
}
