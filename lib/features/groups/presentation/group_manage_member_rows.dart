part of 'group_manage_screen.dart';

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
            icon: Icon(
              Icons.close,
              semanticLabel: l10n.t('group.reject_member'),
            ),
          ),
          IconButton(
            key: Key('group-member-approve-${member.memberId}'),
            tooltip: l10n.t('group.approve_member'),
            onPressed: onApprove,
            color: theme.colorScheme.primary,
            icon: Icon(
              Icons.check,
              semanticLabel: l10n.t('group.approve_member'),
            ),
          ),
        ],
      ),
    );
  }
}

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
          Flexible(child: _RoleChip(role: member.role)),
          if (!isTargetOwner || canTransferOwnership)
            PopupMenuButton<String>(
              key: Key('group-member-menu-${member.user.userId}'),
              tooltip:
                  '${AppLocalizations.of(context).t('common.more')} · ${member.user.username}',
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
