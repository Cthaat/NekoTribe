part of 'group_detail_screen.dart';

class _GroupDetailHeader extends StatelessWidget {
  const _GroupDetailHeader({
    required this.group,
    required this.busy,
    required this.onToggleMembership,
  });
  final V2Group group;
  final bool busy;
  final VoidCallback onToggleMembership;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final scheme = theme.colorScheme;
    return SurfaceCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Hero(
            tag: 'group-cover-${group.groupId}',
            child: SizedBox(
              height: 132,
              width: double.infinity,
              child: group.coverUrl != null && group.coverUrl!.trim().isNotEmpty
                  ? AppMediaImage(
                      url: group.coverUrl!,
                      height: 132,
                      width: double.infinity,
                      borderRadius: BorderRadius.zero,
                    )
                  : SubtleGridBox(
                      backgroundColor: social.surfaceSubtle,
                      child: const SizedBox.expand(),
                    ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    AppAvatar(
                      url: group.avatarUrl,
                      size: 56,
                      name: group.name,
                      seed: group.groupId,
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            group.name,
                            style: theme.textTheme.titleLarge?.copyWith(
                              fontSize: 18,
                              fontWeight: FontWeight.w600,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          const SizedBox(height: 6),
                          Wrap(
                            spacing: 12,
                            runSpacing: 4,
                            children: [
                              _MetaPiece(
                                icon: Icons.people_outline,
                                text:
                                    '${group.memberCount} ${l10n.t('group.members')}',
                              ),
                              _MetaPiece(
                                icon: Icons.lock_outline,
                                text: group.privacyDesc.isEmpty
                                    ? group.privacy
                                    : group.privacyDesc,
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                if (group.description.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Text(
                    group.description,
                    style: theme.textTheme.bodyMedium?.copyWith(height: 1.6),
                  ),
                ],
                if (group.tags.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: group.tags
                        .map((t) => PillTag(label: '#$t'))
                        .toList(),
                  ),
                ],
                const SizedBox(height: 14),
                SizedBox(
                  width: double.infinity,
                  child: FilledButton(
                    onPressed: busy || !_canChangeMembership(group)
                        ? null
                        : onToggleMembership,
                    style: FilledButton.styleFrom(
                      shape: const StadiumBorder(),
                      backgroundColor: group.membership.isMember
                          ? social.surfaceSubtle
                          : scheme.primary,
                      foregroundColor: group.membership.isMember
                          ? scheme.onSurface
                          : scheme.onPrimary,
                    ),
                    child: busy
                        ? const SizedBox(
                            height: 16,
                            width: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Text(
                            l10n.t(_membershipLabel(group)),
                            style: const TextStyle(fontWeight: FontWeight.w600),
                          ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

String _membershipLabel(V2Group group) {
  if (group.membership.status == 'pending') return 'group.cancel_request';
  if (_activeMember(group) || group.membership.status == 'muted') {
    return group.membership.role == 'owner'
        ? 'group.membership_owner'
        : 'group.leave';
  }
  return _canChangeMembership(group)
      ? 'group.join'
      : 'group.membership_unavailable';
}

class _MetaPiece extends StatelessWidget {
  const _MetaPiece({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 14, color: theme.colorScheme.onSurfaceVariant),
        const SizedBox(width: 4),
        Text(
          text,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      ],
    );
  }
}
