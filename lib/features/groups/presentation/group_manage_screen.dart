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

part 'group_manage_settings.dart';
part 'group_manage_invites.dart';
part 'group_manage_members.dart';
part 'group_manage_member_rows.dart';
part 'group_manage_tools.dart';

bool _canManageGroup(String? role) {
  return role == 'owner' || role == 'admin' || role == 'moderator';
}

class GroupManageScreen extends StatelessWidget {
  const GroupManageScreen({super.key, required this.slug});

  final String slug;

  @override
  Widget build(BuildContext context) {
    // A new slug must never reuse controllers or pending writes from another group.
    return _GroupEditor(key: ValueKey(slug), slug: slug);
  }
}

class _GroupEditor extends ConsumerStatefulWidget {
  const _GroupEditor({required super.key, required this.slug});
  final String slug;
  @override
  ConsumerState<_GroupEditor> createState() => _GroupManageScreenState();
}

class _GroupManageScreenState extends ConsumerState<_GroupEditor> {
  final _name = TextEditingController();
  final _description = TextEditingController();
  final _tags = TextEditingController();
  final _inviteMaxUses = TextEditingController(text: '100');
  final _inviteExpireHours = TextEditingController(text: '168');
  final _deleteConfirm = TextEditingController();
  final _memberSearch = TextEditingController();
  V2Group? _group;
  V2GroupNotificationPreference? _notificationPreference;
  List<V2GroupMember> _members = [];
  int _membersPage = 1;
  int _membersRevision = 0;
  bool _membersHasNext = false;
  bool _membersLoadingMore = false;
  String? _avatarUrl;
  String? _coverUrl;
  String _privacy = 'public';
  String _category = 'tech';
  String _postPermission = 'all';
  bool _joinApproval = false;
  bool _loading = true;
  bool _saving = false;
  bool _deleting = false;
  bool _uploadingAvatar = false;
  bool _uploadingCover = false;
  bool _notificationSaving = false;
  Object? _error;

  void _update(VoidCallback change) => setState(change);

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

  Future<void> _load() async {
    if (!mounted) return;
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

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final group = _group;
    final isOwner = group?.membership.role == 'owner';
    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.t('group.manage')),
        actions: _managementActions(l10n, group, isOwner),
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
                    ..._settings(l10n, theme),
                    ..._invitationSettings(l10n, group),
                    if (isOwner) ..._ownerSettings(l10n, theme),
                    ..._memberSettings(l10n, theme, isOwner),
                  ],
                ),
              ),
            ),
    );
  }
}
