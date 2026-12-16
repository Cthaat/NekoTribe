// 群组定向邀请弹窗，支持搜索用户、选择接收人并附带留言发送单次有效的定向群组邀请。
// 通过搜索修订号防止旧结果乱序覆盖，通过 UTF-8 字节上限与回执校验保证提交合法性，并在服务端结果不确定时锁定表单避免重复发送。

import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../users/domain/user_models.dart';

/// 发送定向群组邀请的玻璃态弹窗组件；发送成功后通过 `Navigator.pop(true)` 通知调用方刷新。
class GroupInviteRecipientDialog extends ConsumerStatefulWidget {
  /// 构造定向邀请弹窗，传入目标群组 ID 与邀请有效小时数。
  const GroupInviteRecipientDialog({
    super.key,
    required this.groupId,
    required this.expireHours,
  });

  /// 目标群组 ID。
  final int groupId;

  /// 定向邀请的有效时长（小时），透传给创建邀请接口。
  final int expireHours;

  @override
  ConsumerState<GroupInviteRecipientDialog> createState() =>
      _GroupInviteRecipientDialogState();
}

/// `GroupInviteRecipientDialog` 的状态管理类，维护用户搜索、选中态、发送中及不确定结果锁定状态。
class _GroupInviteRecipientDialogState
    extends ConsumerState<GroupInviteRecipientDialog> {
  final _query = TextEditingController();
  final _message = TextEditingController();
  late final VoidCallback _stopSessionListener;
  List<V2PublicUser> _results = [];
  V2PublicUser? _recipient;
  String? _notice;

  /// 递增搜索修订号，用于丢弃输入变更后才返回的过期搜索结果。
  int _searchRevision = 0;
  bool _searching = false;
  bool _sending = false;

  /// 标记提交出现非明确 4xx 错误（如超时/5xx/异常回执），此时服务端是否已建单未知，须禁止再次提交。
  bool _unknown = false;
  bool _expired = false;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopSessionListener = store.listenSessionChanges(_expire);
  }

  @override
  void dispose() {
    _stopSessionListener();
    _query.dispose();
    _message.dispose();
    super.dispose();
  }

  /// 会话变更时清空输入、候选列表与选中接收人，并锁定弹窗为失效态。
  void _expire() {
    if (!mounted || _expired) return;
    _query.clear();
    _message.clear();
    setState(() {
      _expired = true;
      _searching = false;
      _sending = false;
      _results = [];
      _recipient = null;
      _notice = null;
    });
  }

  /// 搜索关键词变动时递增修订号以作废在途搜索，同时重置已选接收人与提示文案。
  void _queryChanged(String _) {
    _searchRevision++;
    setState(() {
      _results = [];
      _recipient = null;
      _searching = false;
      _notice = null;
    });
  }

  /// 执行用户搜索（至少输入 2 个非空白字符），并对返回用户按合法安全 `userId` 去重过滤。
  Future<void> _search() async {
    final query = _query.text.trim();
    if (_expired || _unknown || _searching || _sending || query.length < 2) {
      return;
    }
    final revision = ++_searchRevision;
    // 闭包捕获本次搜索修订号，用于在异步返回时过滤过期或会话失效响应。
    bool current() => mounted && !_expired && revision == _searchRevision;
    setState(() {
      _searching = true;
      _recipient = null;
      _results = [];
      _notice = null;
    });
    try {
      final page = await ref
          .read(usersApiProvider)
          .searchUsers(query, size: 12);
      if (!current()) return;
      // 过滤掉 ID 越界或无用户名的异常条目，并按 `userId` 去重保持候选列表稳定。
      final users = {
        for (final user in page.items)
          if (user.userId > 0 &&
              user.userId <= 9007199254740991 &&
              user.username.isNotEmpty)
            user.userId: user,
      };
      setState(() {
        _results = users.values.toList();
        if (_results.isEmpty) _notice = 'group.invite_recipient.empty';
      });
    } catch (_) {
      if (current()) {
        setState(() => _notice = 'group.invite_recipient.search_failed');
      }
    } finally {
      if (current()) setState(() => _searching = false);
    }
  }

  /// 向已选用户提交一次性定向邀请，核验回执合法性并在不确定故障时锁定重发。
  Future<void> _send() async {
    final recipient = _recipient;
    if (_expired || _unknown || _sending || _searching || recipient == null) {
      return;
    }
    final message = _message.text.trim();
    // 按 UTF-8 字节数而非 Dart UTF-16 长度校验，与后端数据库/协议字节上限（200 字节）严格对齐。
    if (utf8.encode(message).length > 200) {
      setState(() => _notice = 'group.invite_recipient.message_too_long');
      return;
    }
    setState(() {
      _sending = true;
      _notice = null;
    });
    try {
      final invite = await ref
          .read(groupsApiProvider)
          .createInvite(widget.groupId, {
            'invitee_id': recipient.userId,
            'max_uses': 1,
            'expire_hours': widget.expireHours,
            if (message.isNotEmpty) 'message': message,
          });
      if (!mounted || _expired) return;
      // 定向邀请回执必须返回合法安全整型 `inviteId` 且不应携带公开 `inviteCode`。
      if (invite.inviteId <= 0 ||
          invite.inviteId > 9007199254740991 ||
          invite.inviteCode != null) {
        throw const FormatException('Invalid directed invite receipt');
      }
      Navigator.of(context).pop(true);
    } catch (error) {
      if (!mounted || _expired) return;
      final status = error is ApiException ? error.statusCode : null;
      // 明确的 4xx 业务拒绝说明后端未创建邀请，允许用户修改后重试；其余错误（网络中断/5xx/畸形回执）视为状态未知并锁定弹窗。
      final rejected =
          status == 400 ||
          status == 401 ||
          status == 403 ||
          status == 404 ||
          status == 422 ||
          status == 429;
      setState(() {
        _unknown = !rejected;
        _notice = _unknown
            ? 'group.invite_recipient.unknown'
            : 'group.invite_recipient.rejected';
      });
    } finally {
      if (mounted && !_expired) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    // API 客户端因会话或环境切换重建时立即失效弹窗，防止旧弹窗向新客户端发起请求。
    ref.listen(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    String label(String key) => l10n.t('group.invite_recipient.$key');
    final canEdit = !_expired && !_sending && !_unknown;
    return LiquidGlassAlertContent(
      title: Text(label('title')),
      content: SizedBox(
        width: 420,
        child: _expired
            ? Text(l10n.t('group.audit.expired'))
            : Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  TextField(
                    key: const Key('group-invite-recipient-query'),
                    controller: _query,
                    enabled: canEdit,
                    textInputAction: TextInputAction.search,
                    onChanged: _queryChanged,
                    onSubmitted: (_) => _search(),
                    decoration: InputDecoration(
                      labelText: label('query'),
                      suffixIcon: IconButton(
                        tooltip: label('search'),
                        onPressed:
                            canEdit &&
                                _query.text.trim().length >= 2 &&
                                !_searching
                            ? _search
                            : null,
                        icon: const Icon(Icons.search),
                      ),
                    ),
                  ),
                  if (_searching || _sending) const LinearProgressIndicator(),
                  for (final user in _results)
                    ListTile(
                      key: ValueKey('group-invite-recipient-${user.userId}'),
                      selected: _recipient?.userId == user.userId,
                      title: Text('@${user.username}'),
                      subtitle: user.displayName.isEmpty
                          ? null
                          : Text(user.displayName),
                      trailing: _recipient?.userId == user.userId
                          ? const Icon(Icons.check)
                          : null,
                      onTap: canEdit
                          ? () => setState(() => _recipient = user)
                          : null,
                    ),
                  if (_recipient != null)
                    TextField(
                      key: const Key('group-invite-recipient-message'),
                      enabled: canEdit,
                      controller: _message,
                      maxLines: 2,
                      decoration: InputDecoration(labelText: label('message')),
                    ),
                  if (_notice != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 8),
                      child: Text(l10n.t(_notice!)),
                    ),
                ],
              ),
      ),
      actions: [
        TextButton(
          onPressed: _sending ? null : () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          key: const Key('group-invite-recipient-send'),
          onPressed: canEdit && !_searching && _recipient != null
              ? _send
              : null,
          child: Text(label('send')),
        ),
      ],
    );
  }
}
