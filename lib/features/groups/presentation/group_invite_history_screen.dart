// 群组邀请历史查看页面，面向管理员分页展示本群发出的公开邀请码与定向用户邀请记录，并支持复制有效邀请码。
// 结合 `CancelToken`、会话变更监听与 `groupsApiProvider` 实例变更监听，在账号切换或端点变更时立即失效并清空页面数据。

import 'package:dio/dio.dart' show CancelToken;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../domain/group_models.dart';

/// 群组历史邀请列表页，按页展示指定 `groupId` 的全部邀请记录。
class GroupInviteHistoryScreen extends ConsumerStatefulWidget {
  /// 构造群组邀请历史页，传入目标群组 ID。
  const GroupInviteHistoryScreen({super.key, required this.groupId});

  /// 当前查看邀请历史所属的群组 ID。
  final int groupId;

  @override
  ConsumerState<GroupInviteHistoryScreen> createState() =>
      _GroupInviteHistoryScreenState();
}

/// `GroupInviteHistoryScreen` 的状态类，负责分页拉取、跨群响应校验、剪贴板复制与会话失效处理。
class _GroupInviteHistoryScreenState
    extends ConsumerState<GroupInviteHistoryScreen> {
  /// 当前在途邀请列表请求的取消令牌，非空即表示正在加载。
  CancelToken? _request;

  /// 注销会话变更监听的回调句柄。
  late final VoidCallback _stopSessionListener;
  List<V2GroupInvite> _invites = [];
  int _page = 1;
  bool _hasNext = false, _failed = false, _expired = false;

  @override
  void initState() {
    super.initState();
    final session = ref.read(tokenStoreProvider);
    // 若进入页面时会话正处于切换过程中，直接标记为失效而不发起旧会话请求。
    _expired = session.isSessionChanging;
    _stopSessionListener = session.listenSessionChanges(_expire);
    _load(1);
  }

  @override
  void dispose() {
    _stopSessionListener();
    _request?.cancel();
    super.dispose();
  }

  /// 将页面置为会话失效态：中止在途请求并清空已加载的邀请列表。
  void _expire() {
    if (!mounted || _expired) return;
    _request?.cancel();
    setState(() {
      _expired = true;
      _request = null;
      _invites = [];
      _hasNext = false;
    });
  }

  /// 拉取指定页码的群组邀请历史，并校验每条邀请记录均归属当前 `widget.groupId`。
  Future<void> _load(int page) async {
    if (_expired || _request != null) return;
    final request = CancelToken();
    setState(() {
      _request = request;
      _page = page;
      _invites = [];
      _hasNext = false;
      _failed = false;
    });
    try {
      final result = await ref
          .read(groupsApiProvider)
          .groupInvites(widget.groupId, page: page, cancelToken: request);
      if (!mounted || _request != request) return;
      // 校验返回记录的群组归属，防范异常或错位响应泄露其他群组的邀请码。
      if (result.items.any(
        (invite) => invite.group?['group_id'] != widget.groupId,
      )) {
        throw const FormatException('Invalid invite scope');
      }
      setState(() {
        _request = null;
        _invites = result.items;
        _hasNext = result.hasNext;
      });
    } catch (_) {
      if (!mounted || _request != request) return;
      setState(() {
        _request = null;
        _failed = true;
      });
    }
  }

  /// 将有效公开邀请码写入系统剪贴板，并在会话仍有效时弹出提示条。
  Future<void> _copy(String code) async {
    if (_expired) return;
    await Clipboard.setData(ClipboardData(text: code));
    if (!mounted || _expired) return;
    final text = AppLocalizations.of(context).t('group.invite_copied');
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    // 监听 GroupsApi 实例变更（如切换后端地址或重建鉴权客户端），立即使当前视图失效。
    ref.listen(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('group.invite_history.title'))),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (_request != null)
            const LinearProgressIndicator()
          else if (_expired)
            Text(l10n.t('group.audit.expired'))
          else if (_failed)
            Text(l10n.t('group.invite_history.failed'))
          else if (_invites.isEmpty)
            Text(l10n.t('group.invite_history.empty')),
          for (final invite in _invites) _inviteTile(l10n, invite),
          if (!_expired && _request == null)
            Wrap(
              spacing: 8,
              children: [
                if (_failed)
                  OutlinedButton(
                    onPressed: () => _load(_page),
                    child: Text(l10n.t('common.retry')),
                  ),
                if (_page > 1)
                  OutlinedButton(
                    onPressed: () => _load(_page - 1),
                    child: Text(l10n.t('group.audit.previous')),
                  ),
                if (_hasNext)
                  OutlinedButton(
                    onPressed: () => _load(_page + 1),
                    child: Text(l10n.t('group.audit.next')),
                  ),
              ],
            ),
        ],
      ),
    );
  }

  /// 构建单条邀请卡片：定向邀请显示被邀请用户名，公开邀请码在有效时提供复制按钮。
  Widget _inviteTile(AppLocalizations l10n, V2GroupInvite invite) {
    final code = invite.inviteCode;
    final invitee = invite.invitee;
    final inviter = invite.inviter;
    final expires = invite.expiresAt;
    return Card(
      key: ValueKey(invite.inviteId),
      child: ListTile(
        // 有明确被邀请人时展示 `@用户名`，否则回退展示公开邀请码或邀请 ID。
        title: Text(
          invitee == null
              ? code ?? '#${invite.inviteId}'
              : '@${invitee.username}',
        ),
        subtitle: Text(
          [
            '${invite.status} · ${invite.usedCount}/${invite.maxUses ?? '–'}',
            '${l10n.t('group.invite_from')} @${inviter.username}',
            if (expires != null)
              '${l10n.t('group.invite_history.expires')} $expires',
          ].join('\n'),
        ),
        // 仅对仍有效且非定向的公开邀请码暴露复制入口，避免将私人定向邀请误当通用码分享。
        trailing:
            invite.isValid && invitee == null && code != null && code.isNotEmpty
            ? IconButton(
                tooltip: l10n.t('group.invite_history.copy'),
                icon: const Icon(Icons.copy),
                onPressed: () => _copy(code),
              )
            : null,
      ),
    );
  }
}
