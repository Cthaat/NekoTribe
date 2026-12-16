// 群组管理页，供群主、管理员及版主维护群组基础资料、权限配置、邀请链接、成员审批与治理。
// 核心流程：拉取群组详情并校验管理角色，同步拉取首页成员与通知偏好回填表单；支持成员分页加载与按当前页数重拉。
// 上下游交互：调用 `groupsApiProvider` 执行资料更新与成员治理；解散群组时通知 `unreadSummaryProvider` 刷新未读权限状态；
// AppBar 入口按角色与开关衔接审计日志、AI 群组草稿及 B23 群知识库文档面板。

import 'dart:async' show unawaited;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../ai/presentation/ai_group_draft_screen.dart';
import '../../ai/presentation/b23_group_knowledge_docs_sheet.dart';
import '../../notifications/data/unread_summary.dart';
import '../../notifications/presentation/unread_summary_controller.dart';
import '../domain/group_draft_metadata.dart';
import 'group_audit_log_screen.dart';
import 'group_invite_history_screen.dart';
import 'group_invite_recipient_dialog.dart';
import '../domain/group_models.dart';
import 'group_image_upload.dart';

/// 判断指定角色是否具备进入群组管理页及执行治理操作的权限。
bool _canManageGroup(String? role) {
  return role == 'owner' || role == 'admin' || role == 'moderator';
}

/// 群组设置与成员治理主页面，按群组 `slug` 加载目标群组。
class GroupManageScreen extends ConsumerStatefulWidget {
  const GroupManageScreen({super.key, required this.slug});

  /// 待管理群组的唯一路由标识。
  final String slug;

  @override
  ConsumerState<GroupManageScreen> createState() => _GroupManageScreenState();
}

class _GroupManageScreenState extends ConsumerState<GroupManageScreen> {
  // 表单与搜索输入控制器
  final _name = TextEditingController();
  final _description = TextEditingController();
  final _tags = TextEditingController();
  final _inviteMaxUses = TextEditingController(text: '100');
  final _inviteExpireHours = TextEditingController(text: '168');
  final _deleteConfirm = TextEditingController();
  final _memberSearch = TextEditingController();

  // 群组资料、通知偏好与成员分页状态（`_membersRevision` 用于拦截并发重拉产生的过期响应）
  V2Group? _group;
  V2GroupNotificationPreference? _notificationPreference;
  List<V2GroupMember> _members = [];
  int _membersPage = 1;
  int _membersRevision = 0;
  bool _membersHasNext = false;
  bool _membersLoadingMore = false;

  // 可编辑表单字段草稿状态
  String? _avatarUrl;
  String? _coverUrl;
  String _privacy = 'public';
  String _category = 'tech';
  String _postPermission = 'all';
  bool _joinApproval = false;

  // 页面加载与各项写操作互斥标志
  bool _loading = true;
  bool _saving = false;
  bool _deleting = false;
  bool _uploadingAvatar = false;
  bool _uploadingCover = false;
  bool _notificationSaving = false;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _memberSearch.addListener(_refreshMemberSearch);
    _load();
  }

  @override
  void dispose() {
    _name.dispose();
    _description.dispose();
    _tags.dispose();
    _inviteMaxUses.dispose();
    _inviteExpireHours.dispose();
    _deleteConfirm.dispose();
    _memberSearch.removeListener(_refreshMemberSearch);
    _memberSearch.dispose();
    super.dispose();
  }

  /// 成员搜索词变更时触发本地列表重绘。
  void _refreshMemberSearch() {
    if (mounted) setState(() {});
  }

  /// 过滤出待管理员审批的入群申请成员。
  List<V2GroupMember> get _pendingMembers {
    return _members.where((member) => member.status == 'pending').toList();
  }

  /// 过滤出非待审成员，并按搜索框内容在昵称与用户名上做大小写不敏感匹配。
  List<V2GroupMember> get _managedMembers {
    final query = _memberSearch.text.trim().toLowerCase();
    final activeMembers = _members
        .where((member) => member.status != 'pending')
        .toList();
    if (query.isEmpty) return activeMembers;
    return activeMembers.where((member) {
      final displayName = member.user.displayName.isEmpty
          ? member.user.username
          : member.user.displayName;
      return displayName.toLowerCase().contains(query) ||
          member.user.username.toLowerCase().contains(query);
    }).toList();
  }

  /// 拉取群组资料、首页成员列表与通知偏好，并校验管理角色及将合法枚举值回填表单。
  Future<void> _load() async {
    final revision = ++_membersRevision;
    setState(() {
      _loading = true;
      _membersLoadingMore = false;
      _error = null;
    });
    try {
      final api = ref.read(groupsApiProvider);
      final group = await api.getGroup(widget.slug);
      if (!mounted || revision != _membersRevision) return;
      // 非群主/管理员/版主直接阻断渲染并展示无权限空态。
      if (!_canManageGroup(group.membership.role)) {
        setState(() {
          _group = group;
          _loading = false;
          _error = Exception('forbidden');
        });
        return;
      }
      final members = await api.members(group.groupId, page: 1);
      if (!mounted || revision != _membersRevision) return;
      V2GroupNotificationPreference? preference;
      try {
        // 通知偏好接口降级容错：读取失败时不阻塞群组管理主流程。
        preference = await api.getNotificationPreference(group.groupId);
      } catch (_) {}
      if (!mounted || revision != _membersRevision) return;
      _memberSearch.clear();
      setState(() {
        _group = group;
        _notificationPreference = preference;
        _members = members.items;
        _membersPage = 1;
        _membersHasNext = members.hasNext;
        _membersLoadingMore = false;
        _name.text = group.name;
        _description.text = group.description;
        _tags.text = group.tags.join(', ');
        _avatarUrl = group.avatarUrl ?? '';
        _coverUrl = group.coverUrl ?? '';
        // 服务端返回未知枚举值时回退默认安全选项，防止下拉组件断言失败。
        _privacy = groupPrivacyValues.contains(group.privacy)
            ? group.privacy
            : 'public';
        _category =
            group.category != null &&
                groupCategoryValues.contains(group.category)
            ? group.category!
            : 'tech';
        _postPermission =
            groupPostPermissionValues.contains(group.postPermission)
            ? group.postPermission
            : 'all';
        _joinApproval = group.joinApproval;
        _deleteConfirm.clear();
        _loading = false;
      });
    } catch (e) {
      if (!mounted || revision != _membersRevision) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 分页加载下一页群组成员，并按 `memberId` 合并去重。
  Future<void> _loadMoreMembers() async {
    final group = _group;
    if (group == null || _membersLoadingMore || !_membersHasNext || _loading) {
      return;
    }
    final revision = ++_membersRevision;
    setState(() => _membersLoadingMore = true);
    try {
      final next = _membersPage + 1;
      final page = await ref
          .read(groupsApiProvider)
          .members(group.groupId, page: next);
      if (!mounted || revision != _membersRevision) return;
      setState(() {
        _members = {
          for (final member in _members) member.memberId: member,
          for (final member in page.items) member.memberId: member,
        }.values.toList();
        _membersPage = next;
        _membersHasNext = page.hasNext;
        _membersLoadingMore = false;
      });
    } catch (e) {
      if (!mounted || revision != _membersRevision) return;
      setState(() => _membersLoadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 成员治理操作后按当前已浏览页数（上限 50 页）从第 1 页顺序重拉，保证列表与服务端状态一致。
  Future<void> _reloadMembers() async {
    final group = _group;
    if (group == null || _loading) return;
    final revision = ++_membersRevision;
    setState(() => _membersLoadingMore = true);
    final pages = _membersPage.clamp(1, 50);
    try {
      final api = ref.read(groupsApiProvider);
      final all = <int, V2GroupMember>{};
      var hasNext = false;
      var lastPage = 1;
      for (var p = 1; p <= pages; p++) {
        final page = await api.members(group.groupId, page: p);
        if (!mounted || revision != _membersRevision) return;
        for (final member in page.items) {
          all[member.memberId] = member;
        }
        hasNext = page.hasNext;
        lastPage = p;
        if (!page.hasNext) break;
      }
      setState(() {
        _members = all.values.toList();
        _membersPage = lastPage;
        _membersHasNext = hasNext;
        _membersLoadingMore = false;
      });
    } catch (e) {
      if (!mounted || revision != _membersRevision) return;
      setState(() => _membersLoadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 保存群组名称、简介、头像/封面、隐私级别、分类、标签以及入群与发帖权限配置。
  Future<void> _save() async {
    if (_group == null || _saving) return;
    setState(() => _saving = true);
    try {
      final next = await ref
          .read(groupsApiProvider)
          .updateGroup(
            groupId: _group!.groupId,
            name: _name.text.trim(),
            description: _description.text.trim(),
            avatarUrl: _avatarUrl ?? '',
            coverUrl: _coverUrl ?? '',
            privacy: _privacy,
            category: _category,
            tags: groupDraftTags(_tags.text),
            joinApproval: _joinApproval,
            postPermission: _postPermission,
          );
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        _group = next;
        _tags.text = next.tags.join(', ');
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.updated'))));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// 更新当前用户针对该群组的通知推送偏好开关。
  Future<void> _setNotifications(bool enabled) async {
    if (_group == null || _notificationSaving) return;
    setState(() => _notificationSaving = true);
    try {
      final next = await ref
          .read(groupsApiProvider)
          .setNotificationPreference(
            groupId: _group!.groupId,
            isEnabled: enabled,
          );
      if (!mounted) return;
      setState(() => _notificationPreference = next);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) setState(() => _notificationSaving = false);
    }
  }

  /// 选取并上传群组头像（`cover: false`）或封面图（`cover: true`），上传互斥且结果暂存于本地表单状态。
  Future<void> _pickGroupImage({required bool cover}) async {
    if (_uploadingAvatar || _uploadingCover) return;
    setState(() {
      if (cover) {
        _uploadingCover = true;
      } else {
        _uploadingAvatar = true;
      }
    });
    try {
      final url = await pickAndUploadGroupImage(
        ref: ref,
        altText: _name.text.trim(),
      );
      if (!mounted || url == null) return;
      setState(() {
        if (cover) {
          _coverUrl = url;
        } else {
          _avatarUrl = url;
        }
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) {
        setState(() {
          if (cover) {
            _uploadingCover = false;
          } else {
            _uploadingAvatar = false;
          }
        });
      }
    }
  }

  /// 变更指定成员的群内角色并重拉成员列表。
  Future<void> _changeMemberRole(V2GroupMember member, String role) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .changeMemberRole(
            groupId: _group!.groupId,
            userId: member.user.userId,
            role: role,
          );
      await _reloadMembers();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.member_updated'))));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 批准（`approved: true`）或拒绝（`approved: false`）待审成员的入群申请。
  Future<void> _approveMember(V2GroupMember member, bool approved) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .approveMember(
            groupId: _group!.groupId,
            memberId: member.memberId,
            approved: approved,
          );
      await _reloadMembers();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            approved
                ? l10n.t('group.member_approved')
                : l10n.t('group.member_rejected'),
          ),
        ),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 将群主身份转让给目标活跃成员，并整页重载以刷新当前操作者的降级权限视图。
  Future<void> _transferOwnership(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .transferOwnership(
            groupId: _group!.groupId,
            newOwnerId: member.user.userId,
          );
      await _load();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.ownership_transferred'))),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 对指定成员实施默认 24 小时禁言并刷新成员状态。
  Future<void> _muteMember(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .muteMember(
            groupId: _group!.groupId,
            userId: member.user.userId,
            durationHours: 24,
          );
      await _reloadMembers();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 解除指定成员的禁言状态并刷新成员列表。
  Future<void> _unmuteMember(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .unmuteMember(groupId: _group!.groupId, userId: member.user.userId);
      await _reloadMembers();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 将指定成员移出群组并刷新成员列表。
  Future<void> _removeMember(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .removeMember(groupId: _group!.groupId, userId: member.user.userId);
      await _reloadMembers();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.member_removed'))));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 生成通用群组邀请码；若服务端返回邀请码则弹出液态玻璃对话框供用户一键复制。
  Future<void> _createInvite() async {
    if (_group == null) return;
    try {
      final invite = await ref.read(groupsApiProvider).createInvite(
        _group!.groupId,
        {
          'max_uses': _positiveInt(_inviteMaxUses.text, fallback: 100),
          'expire_hours': _positiveInt(_inviteExpireHours.text, fallback: 168),
        },
      );
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      final code = invite.inviteCode?.trim();
      if (code != null && code.isNotEmpty) {
        await showLiquidGlassDialog<void>(
          context: context,
          builder: (dialogContext) => LiquidGlassAlertContent(
            title: Text(l10n.t('group.invite_created')),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SelectableText(
                  code,
                  style: Theme.of(dialogContext).textTheme.titleMedium
                      ?.copyWith(fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 8),
                Text(
                  l10n.t('group.invite_code_hint'),
                  style: Theme.of(dialogContext).textTheme.bodySmall,
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () async {
                  await Clipboard.setData(ClipboardData(text: code));
                  if (!dialogContext.mounted) return;
                  Navigator.of(dialogContext).pop();
                  if (!mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(l10n.t('group.invite_copied'))),
                  );
                },
                child: Text(l10n.t('common.copy')),
              ),
              FilledButton(
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: Text(l10n.t('common.done')),
              ),
            ],
          ),
        );
      } else {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(l10n.t('group.invite_created'))));
      }
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 校验邀请有效期（1~8760 小时）后弹出定向邀请指定用户的对话框。
  Future<void> _inviteRecipient(V2Group group) async {
    final l10n = AppLocalizations.of(context);
    final hours = int.tryParse(_inviteExpireHours.text.trim());
    if (hours == null || hours < 1 || hours > 8760) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.invite_recipient.invalid_hours'))),
      );
      return;
    }
    final sent = await showLiquidGlassDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) => GroupInviteRecipientDialog(
        groupId: group.groupId,
        expireHours: hours,
      ),
    );
    if (sent != true || !mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(l10n.t('group.invite_recipient.sent'))),
    );
  }

  /// 解散并删除群组：强制要求确认输入框与群名称完全一致，成功后通知未读摘要并跳转回 `/groups`。
  Future<void> _deleteGroup() async {
    final group = _group;
    if (group == null || _deleting || _deleteConfirm.text != group.name) {
      return;
    }
    setState(() => _deleting = true);
    // 捕获未读摘要权限变更句柄，删群后即时刷新全局未读计数。
    final permissionChanged = unreadSummaryEnabled
        ? ref.read(unreadSummaryProvider.notifier).capturePermissionChange()
        : null;
    try {
      await ref.read(groupsApiProvider).deleteGroup(group.groupId);
      permissionChanged?.call();
      if (!mounted) return;
      context.go('/groups');
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) setState(() => _deleting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final pendingMembers = _pendingMembers;
    final managedMembers = _managedMembers;
    final group = _group;
    final isOwner = group?.membership.role == 'owner';
    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.t('group.manage')),
        actions: [
          // 群组审计日志入口：仅活跃管理员可见
          if (!_loading &&
              _error == null &&
              group != null &&
              group.membership.status == 'active' &&
              _canManageGroup(group.membership.role))
            IconButton(
              icon: const Icon(Icons.history),
              tooltip: l10n.t('group.audit.title'),
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute<void>(
                  builder: (_) => GroupAuditLogScreen(groupId: group.groupId),
                ),
              ),
            ),
          // AI 群组草稿入口
          if (!_loading &&
              _error == null &&
              group != null &&
              canUseGroupDrafts(group))
            TextButton.icon(
              icon: const Icon(Icons.edit_note_outlined),
              label: Text(l10n.t('ai.groupDraft.title')),
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute<void>(
                  builder: (_) => AiGroupDraftScreen(
                    groupId: group.groupId,
                    slug: group.slug,
                  ),
                ),
              ),
            ),
          // B23 群知识库文档管理面板：仅开启特性开关的活跃群主可见
          if (ref.watch(b23AiReadingEnabledProvider) &&
              !_loading &&
              _error == null &&
              group != null &&
              group.membership.status == 'active' &&
              isOwner)
            IconButton(
              key: const Key('b23-group-knowledge-docs'),
              icon: const Icon(Icons.menu_book_outlined),
              tooltip: l10n.t('b23.knowledge.open_action'),
              onPressed: () => unawaited(
                showB23GroupKnowledgeDocsSheet(
                  context: context,
                  groupId: group.groupId,
                ),
              ),
            ),
        ],
      ),
      body: _loading
          ? const LoadingView()
          : _error != null
          ? (_error.toString().contains('forbidden')
                ? EmptyView(
                    message: l10n.t('error.forbidden'),
                    icon: Icons.lock_outline,
                    actionLabel: l10n.t('common.back'),
                    onAction: () => context.pop(),
                  )
                : ErrorView(error: _error!, onRetry: _load))
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: ListView(
                  padding: const EdgeInsets.all(16),
                  children: [
                    // 群头像上传与清除区
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.center,
                      children: [
                        AppAvatar(url: _avatarUrl, size: 72),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                l10n.t('group.avatar'),
                                style: theme.textTheme.titleSmall?.copyWith(
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                              const SizedBox(height: 4),
                              Text(
                                l10n.t('group.avatar_hint'),
                                style: theme.textTheme.bodySmall?.copyWith(
                                  color: theme.colorScheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                        ),
                        IconButton.filledTonal(
                          key: const Key('group-manage-avatar-button'),
                          tooltip: l10n.t('group.upload_avatar'),
                          onPressed: _uploadingAvatar
                              ? null
                              : () => _pickGroupImage(cover: false),
                          icon: _uploadingAvatar
                              ? const SizedBox.square(
                                  dimension: 18,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                )
                              : const Icon(Icons.photo_camera_outlined),
                        ),
                        if (_avatarUrl != null && _avatarUrl!.isNotEmpty)
                          IconButton(
                            key: const Key('group-manage-avatar-clear-button'),
                            tooltip: l10n.t('common.cancel'),
                            onPressed: _uploadingAvatar
                                ? null
                                : () => setState(() => _avatarUrl = ''),
                            icon: const Icon(Icons.close),
                          ),
                      ],
                    ),
                    const SizedBox(height: 16),
                    // 群封面上传、清除与预览区
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            l10n.t('group.cover'),
                            style: theme.textTheme.titleSmall?.copyWith(
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        IconButton.filledTonal(
                          key: const Key('group-manage-cover-button'),
                          tooltip: l10n.t('group.upload_cover'),
                          onPressed: _uploadingCover
                              ? null
                              : () => _pickGroupImage(cover: true),
                          icon: _uploadingCover
                              ? const SizedBox.square(
                                  dimension: 18,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                )
                              : const Icon(Icons.image_outlined),
                        ),
                        if (_coverUrl != null && _coverUrl!.isNotEmpty)
                          IconButton(
                            key: const Key('group-manage-cover-clear-button'),
                            tooltip: l10n.t('common.cancel'),
                            onPressed: _uploadingCover
                                ? null
                                : () => setState(() => _coverUrl = ''),
                            icon: const Icon(Icons.close),
                          ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    SizedBox(
                      height: 132,
                      child: _coverUrl == null || _coverUrl!.isEmpty
                          ? DecoratedBox(
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(14),
                                color:
                                    theme.colorScheme.surfaceContainerHighest,
                              ),
                              child: Center(
                                child: Text(
                                  l10n.t('group.cover_hint'),
                                  style: theme.textTheme.bodyMedium?.copyWith(
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            )
                          : AppMediaImage(
                              url: _coverUrl!,
                              height: 132,
                              width: double.infinity,
                              borderRadius: BorderRadius.circular(14),
                            ),
                    ),
                    const SizedBox(height: 16),
                    // 群组基础信息、隐私/分类、入群审批及发帖权限表单
                    TextField(
                      key: const Key('group-manage-name-field'),
                      controller: _name,
                      maxLength: 50,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.name'),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      key: const Key('group-manage-description-field'),
                      controller: _description,
                      minLines: 3,
                      maxLines: 6,
                      maxLength: 500,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.description'),
                      ),
                    ),
                    const SizedBox(height: 12),
                    DropdownButtonFormField<String>(
                      key: const Key('group-manage-privacy-field'),
                      initialValue: _privacy,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.privacy'),
                      ),
                      items: groupPrivacyValues
                          .map(
                            (value) => DropdownMenuItem(
                              value: value,
                              child: Text(l10n.t('group.privacy.$value')),
                            ),
                          )
                          .toList(),
                      onChanged: (value) {
                        if (value == null) return;
                        setState(() => _privacy = value);
                      },
                    ),
                    const SizedBox(height: 12),
                    DropdownButtonFormField<String>(
                      key: const Key('group-manage-category-field'),
                      initialValue: _category,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.category'),
                      ),
                      items: groupCategoryValues
                          .map(
                            (value) => DropdownMenuItem(
                              value: value,
                              child: Text(l10n.t('group.category.$value')),
                            ),
                          )
                          .toList(),
                      onChanged: (value) {
                        if (value == null) return;
                        setState(() => _category = value);
                      },
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      key: const Key('group-manage-tags-field'),
                      controller: _tags,
                      maxLength: 160,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.tags'),
                        hintText: l10n.t('group.tags_hint'),
                      ),
                    ),
                    const SizedBox(height: 8),
                    SwitchListTile(
                      key: const Key('group-manage-join-approval-switch'),
                      contentPadding: EdgeInsets.zero,
                      title: Text(l10n.t('group.join_approval')),
                      subtitle: Text(l10n.t('group.join_approval_hint')),
                      value: _joinApproval,
                      onChanged: (value) =>
                          setState(() => _joinApproval = value),
                    ),
                    const SizedBox(height: 8),
                    DropdownButtonFormField<String>(
                      key: const Key('group-manage-post-permission-field'),
                      initialValue: _postPermission,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.post_permission'),
                      ),
                      items: groupPostPermissionValues
                          .map(
                            (value) => DropdownMenuItem(
                              value: value,
                              child: Text(
                                l10n.t('group.post_permission.$value'),
                              ),
                            ),
                          )
                          .toList(),
                      onChanged: (value) {
                        if (value == null) return;
                        setState(() => _postPermission = value);
                      },
                    ),
                    if (_notificationPreference != null) ...[
                      const SizedBox(height: 12),
                      SwitchListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(l10n.t('group.notifications')),
                        subtitle: Text(l10n.t('group.notifications_hint')),
                        value: _notificationPreference!.isEnabled,
                        onChanged: _notificationSaving
                            ? null
                            : (value) => _setNotifications(value),
                      ),
                    ],
                    const SizedBox(height: 12),
                    // 邀请参数配置与保存/邀请操作按钮组
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key(
                              'group-manage-invite-max-uses-field',
                            ),
                            controller: _inviteMaxUses,
                            keyboardType: TextInputType.number,
                            decoration: InputDecoration(
                              labelText: l10n.t('group.invite_max_uses'),
                            ),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: TextField(
                            key: const Key(
                              'group-manage-invite-expire-hours-field',
                            ),
                            controller: _inviteExpireHours,
                            keyboardType: TextInputType.number,
                            decoration: InputDecoration(
                              labelText: l10n.t('group.invite_expire_hours'),
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Row(
                      children: [
                        Expanded(
                          child: FilledButton.icon(
                            onPressed: _saving ? null : _save,
                            icon: _saving
                                ? const SizedBox(
                                    height: 16,
                                    width: 16,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                    ),
                                  )
                                : const Icon(Icons.save_outlined),
                            label: Text(l10n.t('common.save')),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: _createInvite,
                            icon: const Icon(Icons.mail_outline),
                            label: Text(l10n.t('group.create_invite')),
                          ),
                        ),
                      ],
                    ),
                    if (group != null &&
                        group.membership.status == 'active' &&
                        _canManageGroup(group.membership.role)) ...[
                      OutlinedButton.icon(
                        key: const Key('group-manage-invite-recipient'),
                        icon: const Icon(Icons.person_add_outlined),
                        label: Text(l10n.t('group.invite_recipient.title')),
                        onPressed: () => _inviteRecipient(group),
                      ),
                      OutlinedButton.icon(
                        key: const Key('group-manage-invite-history'),
                        icon: const Icon(Icons.mark_email_read_outlined),
                        label: Text(l10n.t('group.invite_history.title')),
                        onPressed: () => Navigator.of(context).push<void>(
                          MaterialPageRoute<void>(
                            builder: (_) => GroupInviteHistoryScreen(
                              groupId: group.groupId,
                            ),
                          ),
                        ),
                      ),
                    ],
                    const SizedBox(height: 24),
                    // 危险操作区（仅群主可见）：输入完整群名称后解锁删除群组按钮
                    if (isOwner) ...[
                      Text(
                        l10n.t('group.danger_title'),
                        style: theme.textTheme.titleSmall?.copyWith(
                          color: theme.colorScheme.error,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 8),
                      TextField(
                        key: const Key('group-manage-delete-confirm-field'),
                        controller: _deleteConfirm,
                        decoration: InputDecoration(
                          labelText: l10n.t('group.delete_confirm'),
                          hintText: _group?.name ?? '',
                        ),
                        onChanged: (_) => setState(() {}),
                      ),
                      const SizedBox(height: 8),
                      FilledButton.icon(
                        key: const Key('group-manage-delete-button'),
                        style: FilledButton.styleFrom(
                          backgroundColor: theme.colorScheme.error,
                          foregroundColor: theme.colorScheme.onError,
                        ),
                        onPressed:
                            _deleting ||
                                _group == null ||
                                _deleteConfirm.text != _group!.name
                            ? null
                            : _deleteGroup,
                        icon: _deleting
                            ? const SizedBox(
                                height: 16,
                                width: 16,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.delete_outline),
                        label: Text(l10n.t('group.delete')),
                      ),
                      const SizedBox(height: 24),
                    ],
                    // 成员治理区：待审入群申请队列 + 支持本地搜索与分页的成员列表
                    Text(
                      l10n.t('group.members_title'),
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 8),
                    if (pendingMembers.isNotEmpty) ...[
                      Text(
                        l10n.t('group.pending_members'),
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 8),
                      Container(
                        decoration: BoxDecoration(
                          color: theme.cardTheme.color,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: theme.dividerColor),
                        ),
                        child: Column(
                          children: [
                            for (var i = 0; i < pendingMembers.length; i++) ...[
                              if (i > 0)
                                Divider(
                                  height: 1,
                                  indent: 60,
                                  color: theme.dividerColor,
                                ),
                              _PendingMemberRow(
                                member: pendingMembers[i],
                                onApprove: () =>
                                    _approveMember(pendingMembers[i], true),
                                onReject: () =>
                                    _approveMember(pendingMembers[i], false),
                              ),
                            ],
                          ],
                        ),
                      ),
                      const SizedBox(height: 16),
                    ],
                    TextField(
                      key: const Key('group-member-search-field'),
                      controller: _memberSearch,
                      decoration: InputDecoration(
                        labelText: l10n.t('group.member_search'),
                        prefixIcon: const Icon(Icons.search),
                      ),
                    ),
                    const SizedBox(height: 8),
                    Container(
                      decoration: BoxDecoration(
                        color: theme.cardTheme.color,
                        borderRadius: BorderRadius.circular(14),
                        border: Border.all(color: theme.dividerColor),
                      ),
                      child: Column(
                        children: [
                          for (var i = 0; i < managedMembers.length; i++) ...[
                            if (i > 0)
                              Divider(
                                height: 1,
                                indent: 60,
                                color: theme.dividerColor,
                              ),
                            _MemberRow(
                              member: managedMembers[i],
                              actorRole: _group?.membership.role,
                              onRoleSelected: (role) =>
                                  _changeMemberRole(managedMembers[i], role),
                              onMute: () => _muteMember(managedMembers[i]),
                              onUnmute: () => _unmuteMember(managedMembers[i]),
                              onRemove: () => _removeMember(managedMembers[i]),
                              canTransferOwnership:
                                  isOwner &&
                                  _group?.membership.status == 'active' &&
                                  managedMembers[i].role != 'owner' &&
                                  managedMembers[i].status == 'active',
                              onTransferOwnership: () =>
                                  _transferOwnership(managedMembers[i]),
                            ),
                          ],
                          if (managedMembers.isEmpty)
                            Padding(
                              padding: const EdgeInsets.all(16),
                              child: Text(l10n.t('group.empty_members')),
                            ),
                        ],
                      ),
                    ),
                    if (_membersHasNext) ...[
                      const SizedBox(height: 12),
                      OutlinedButton(
                        key: const Key('group-manage-members-load-more'),
                        onPressed: _membersLoadingMore
                            ? null
                            : _loadMoreMembers,
                        child: _membersLoadingMore
                            ? const SizedBox.square(
                                dimension: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : Text(l10n.t('common.more')),
                      ),
                    ],
                  ],
                ),
              ),
            ),
    );
  }
}

/// 将输入字符串解析为正整数，空值、非法格式或小于 1 时回退到 `fallback`。
int _positiveInt(String value, {required int fallback}) {
  final parsed = int.tryParse(value.trim());
  if (parsed == null || parsed < 1) return fallback;
  return parsed;
}

/// 待审批入群成员行，展示申请者头像/账号及批准、拒绝快捷按钮。
class _PendingMemberRow extends StatelessWidget {
  const _PendingMemberRow({
    required this.member,
    required this.onApprove,
    required this.onReject,
  });

  final V2GroupMember member;
  final VoidCallback onApprove;
  final VoidCallback onReject;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final displayName = member.user.displayName.isEmpty
        ? member.user.username
        : member.user.displayName;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
      child: Row(
        children: [
          AppAvatar(url: member.user.avatarUrl, size: 36),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  displayName,
                  style: theme.textTheme.bodyLarge?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  '@${member.user.username}',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          IconButton(
            key: Key('group-member-reject-${member.memberId}'),
            tooltip: l10n.t('group.reject_member'),
            onPressed: onReject,
            color: theme.colorScheme.error,
            icon: const Icon(Icons.close),
          ),
          IconButton(
            key: Key('group-member-approve-${member.memberId}'),
            tooltip: l10n.t('group.approve_member'),
            onPressed: onApprove,
            color: theme.colorScheme.primary,
            icon: const Icon(Icons.check),
          ),
        ],
      ),
    );
  }
}

/// 群组成员管理行，按当前操作者角色与目标身份动态展示改角色、禁言/解禁、移出及转让群主菜单。
class _MemberRow extends StatelessWidget {
  const _MemberRow({
    required this.member,
    required this.actorRole,
    required this.onRoleSelected,
    required this.onMute,
    required this.onUnmute,
    required this.onRemove,
    required this.canTransferOwnership,
    required this.onTransferOwnership,
  });
  final V2GroupMember member;
  final String? actorRole;
  final ValueChanged<String> onRoleSelected;
  final VoidCallback onMute;
  final VoidCallback onUnmute;
  final VoidCallback onRemove;
  final bool canTransferOwnership;
  final VoidCallback onTransferOwnership;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isTargetOwner = member.role == 'owner';
    final canChangeRoles =
        !isTargetOwner &&
        (actorRole == 'owner' ||
            actorRole == 'admin' ||
            actorRole == 'moderator');
    final canModerateMember =
        !isTargetOwner &&
        (actorRole == 'owner' ||
            actorRole == 'admin' ||
            actorRole == 'moderator');
    // Moderators cannot promote to admin.
    final canSetAdmin = actorRole == 'owner' || actorRole == 'admin';
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
      child: Row(
        children: [
          AppAvatar(url: member.user.avatarUrl, size: 36),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  member.user.displayName.isEmpty
                      ? member.user.username
                      : member.user.displayName,
                  style: theme.textTheme.bodyLarge?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  '@${member.user.username}',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          _RoleChip(role: member.role),
          if (!isTargetOwner || canTransferOwnership)
            PopupMenuButton<String>(
              key: Key('group-member-menu-${member.user.userId}'),
              icon: const Icon(Icons.more_horiz),
              onSelected: (value) {
                switch (value) {
                  case 'role:admin':
                    onRoleSelected('admin');
                    break;
                  case 'role:moderator':
                    onRoleSelected('moderator');
                    break;
                  case 'role:member':
                    onRoleSelected('member');
                    break;
                  case 'mute':
                    onMute();
                    break;
                  case 'unmute':
                    onUnmute();
                    break;
                  case 'remove':
                    onRemove();
                    break;
                  case 'transfer':
                    onTransferOwnership();
                    break;
                }
              },
              itemBuilder: (context) {
                final l10n = AppLocalizations.of(context);
                final muted =
                    member.muteUntil != null && member.muteUntil!.isNotEmpty;
                final items = <PopupMenuEntry<String>>[];
                if (canChangeRoles) {
                  if (canSetAdmin) {
                    items.add(
                      PopupMenuItem(
                        value: 'role:admin',
                        child: Text('${l10n.t('group.change_role')}: admin'),
                      ),
                    );
                  }
                  items.addAll([
                    PopupMenuItem(
                      value: 'role:moderator',
                      child: Text('${l10n.t('group.change_role')}: moderator'),
                    ),
                    PopupMenuItem(
                      value: 'role:member',
                      child: Text('${l10n.t('group.change_role')}: member'),
                    ),
                  ]);
                }
                if (canModerateMember) {
                  items.add(
                    PopupMenuItem(
                      value: muted ? 'unmute' : 'mute',
                      child: Text(
                        muted ? l10n.t('group.unmute') : l10n.t('group.mute'),
                      ),
                    ),
                  );
                  items.add(
                    PopupMenuItem(
                      value: 'remove',
                      child: Text(l10n.t('group.remove_member')),
                    ),
                  );
                }
                if (canTransferOwnership) {
                  items.add(
                    PopupMenuItem(
                      key: Key('group-member-transfer-${member.user.userId}'),
                      value: 'transfer',
                      child: Text(l10n.t('group.transfer_ownership')),
                    ),
                  );
                }
                return items;
              },
            ),
        ],
      ),
    );
  }
}

/// 成员群内角色胶囊标签。
class _RoleChip extends StatelessWidget {
  const _RoleChip({required this.role});

  final String role;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: theme.colorScheme.primary.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        role,
        style: theme.textTheme.bodySmall?.copyWith(
          color: theme.colorScheme.primary,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}
