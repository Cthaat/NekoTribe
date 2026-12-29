part of 'groups_screen.dart';

class _GroupSocialCard extends StatelessWidget {
  const _GroupSocialCard({
    required this.group,
    required this.privacyLabel,
    required this.onTap,
  });

  final V2Group group;
  final String privacyLabel;
  final VoidCallback onTap;

  String _initialFor(String name) {
    final trimmed = name.trim();
    if (trimmed.isEmpty) return 'G';
    return String.fromCharCode(trimmed.runes.first).toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final g = group;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final initial = _initialFor(g.name);
    final hasCover = g.coverUrl != null && g.coverUrl!.trim().isNotEmpty;
    final hasAvatar = g.avatarUrl != null && g.avatarUrl!.trim().isNotEmpty;

    return SurfaceCard(
      radius: AppRadius.card,
      padding: EdgeInsets.zero,
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (hasCover)
            Hero(
              tag: 'group-cover-${g.groupId}',
              child: SizedBox(
                height: 68,
                width: double.infinity,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    AppMediaImage(
                      url: g.coverUrl!,
                      width: double.infinity,
                      height: 68,
                      borderRadius: BorderRadius.zero,
                    ),
                    Positioned(
                      right: 10,
                      top: 10,
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 9,
                          vertical: 3,
                        ),
                        decoration: BoxDecoration(
                          color: social.surfaceCard.withValues(alpha: 0.88),
                          borderRadius: BorderRadius.circular(AppRadius.pill),
                        ),
                        child: Text(
                          privacyLabel,
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: scheme.onSurfaceVariant,
                            fontSize: 11,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          Expanded(
            child: Padding(
              padding: EdgeInsets.fromLTRB(16, hasCover ? 12 : 16, 16, 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Container(
                        width: 44,
                        height: 44,
                        decoration: BoxDecoration(
                          color: social.surfaceSubtle,
                          borderRadius: BorderRadius.circular(14),
                        ),
                        clipBehavior: Clip.antiAlias,
                        child: hasAvatar
                            ? AppMediaImage(
                                url: g.avatarUrl!,
                                width: 44,
                                height: 44,
                                borderRadius: BorderRadius.circular(14),
                              )
                            : Center(
                                child: Text(
                                  initial,
                                  style: theme.textTheme.titleMedium?.copyWith(
                                    color: scheme.onSurfaceVariant,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Text(
                          g.name,
                          style: theme.textTheme.titleMedium?.copyWith(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (!hasCover) ...[
                        const SizedBox(width: 8),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 8,
                            vertical: 3,
                          ),
                          decoration: BoxDecoration(
                            color: social.surfaceSubtle,
                            borderRadius: BorderRadius.circular(AppRadius.pill),
                          ),
                          child: Text(
                            privacyLabel,
                            style: theme.textTheme.labelSmall?.copyWith(
                              color: scheme.onSurfaceVariant,
                              fontSize: 11,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 8),
                  Text(
                    g.description.isEmpty ? '@${g.slug}' : g.description,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: scheme.onSurfaceVariant,
                      fontSize: 13,
                      height: 1.55,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const Spacer(),
                  Row(
                    children: [
                      Icon(
                        Icons.people_outline_rounded,
                        size: 14,
                        color: social.inkTertiary,
                      ),
                      const SizedBox(width: 5),
                      Expanded(
                        child: Text(
                          '${g.memberCount} ${l10n.t('group.members')}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: social.inkTertiary,
                            fontSize: 12,
                            fontWeight: FontWeight.w500,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 11,
                          vertical: 5,
                        ),
                        decoration: BoxDecoration(
                          color: g.membership.isMember
                              ? social.surfaceSubtle
                              : social.primarySoft,
                          borderRadius: BorderRadius.circular(AppRadius.pill),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              g.membership.isMember
                                  ? l10n.t('group.joined_check')
                                  : l10n.t('group.join'),
                              style: TextStyle(
                                color: g.membership.isMember
                                    ? scheme.onSurfaceVariant
                                    : scheme.primary,
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            if (g.membership.isMember) ...[
                              const SizedBox(width: 3),
                              Icon(
                                Icons.check_rounded,
                                size: 13,
                                color: scheme.onSurfaceVariant,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
