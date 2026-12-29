part of 'profile_screen.dart';

class _ProfileHeader extends StatelessWidget {
  const _ProfileHeader({
    required this.user,
    required this.onFollow,
    required this.onMessage,
    required this.onEditProfile,
    required this.restricted,
    this.mutualFollowing = const [],
    this.mutualFollowingTotal = 0,
  });

  final V2PublicUser user;
  final VoidCallback? onFollow;
  final VoidCallback? onMessage;
  final VoidCallback onEditProfile;
  final bool restricted;
  final List<V2PublicUser> mutualFollowing;
  final int mutualFollowingTotal;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final l10n = AppLocalizations.of(context);
    final displayName = user.displayName.trim().isEmpty
        ? user.username
        : user.displayName;

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
      child: Container(
        decoration: BoxDecoration(
          color: social.surfaceCard,
          borderRadius: BorderRadius.circular(AppRadius.card),
          boxShadow: isDark
              ? const <BoxShadow>[]
              : const <BoxShadow>[
                  BoxShadow(
                    color: Color(0x080F172A),
                    blurRadius: 8,
                    offset: Offset(0, 2),
                  ),
                ],
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Stack(
              clipBehavior: Clip.none,
              children: [
                SubtleGridBox(
                  backgroundColor: scheme.surfaceContainer,
                  child: const SizedBox(height: 116, width: double.infinity),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 76, 16, 0),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      TweenAnimationBuilder<double>(
                        tween: Tween(begin: 0.94, end: 1.0),
                        duration: AppMotion.resolve(context, AppMotion.glide),
                        curve: AppMotion.glideCurve,
                        builder: (context, scale, child) =>
                            Transform.scale(scale: scale, child: child),
                        child: Stack(
                          clipBehavior: Clip.none,
                          children: [
                            Container(
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: social.surfaceCard,
                                border: Border.all(
                                  color: social.surfaceCard,
                                  width: 4,
                                ),
                              ),
                              child: _ProfileAvatar(
                                url: user.avatarUrl,
                                id: user.userId,
                                name: displayName,
                              ),
                            ),
                            if (user.onlineStatus == 'online')
                              Positioned(
                                right: 4,
                                bottom: 4,
                                child: Tooltip(
                                  message: l10n.t('profile.online'),
                                  child: Container(
                                    width: 15,
                                    height: 15,
                                    decoration: BoxDecoration(
                                      color: social.statusOnlineFg,
                                      shape: BoxShape.circle,
                                      border: Border.all(
                                        color: social.surfaceCard,
                                        width: 2.5,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                      Padding(
                        padding: const EdgeInsets.only(bottom: 4),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (user.relationship.isSelf)
                              FilledButton.tonal(
                                onPressed: onEditProfile,
                                style: FilledButton.styleFrom(
                                  backgroundColor: scheme.surfaceContainer,
                                  foregroundColor: scheme.onSurface,
                                  elevation: 0,
                                  shape: const StadiumBorder(),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 16,
                                    vertical: 10,
                                  ),
                                ),
                                child: Text(
                                  l10n.t('profile.edit_profile'),
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              )
                            else if (!restricted) ...[
                              IconButton.filledTonal(
                                tooltip: l10n.t('profile.message'),
                                onPressed: onMessage,
                                style: IconButton.styleFrom(
                                  backgroundColor: scheme.surfaceContainer,
                                  foregroundColor: scheme.onSurface,
                                  fixedSize: const Size(38, 38),
                                ),
                                icon: const Icon(Icons.mail_outline, size: 18),
                              ),
                              const SizedBox(width: 8),
                              _FollowButton(
                                isFollowing: user.relationship.isFollowing,
                                followLabel: l10n.t('common.follow'),
                                followingLabel: l10n.t('right_rail.following'),
                                unfollowLabel: l10n.t('common.unfollow'),
                                onTap: onFollow,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Flexible(
                        child: Text(
                          displayName,
                          style: theme.textTheme.titleLarge?.copyWith(
                            fontSize: 18,
                            fontWeight: FontWeight.w600,
                            letterSpacing: -0.2,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (user.verified) ...[
                        const SizedBox(width: 4),
                        Icon(Icons.verified, size: 18, color: scheme.primary),
                      ],
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '@${user.username}',
                    style: theme.textTheme.bodyMedium?.copyWith(
                      fontSize: 13.5,
                      color: social.inkTertiary,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (user.bio.trim().isNotEmpty) ...[
                    const SizedBox(height: 10),
                    Text(
                      user.bio,
                      style: theme.textTheme.bodyMedium?.copyWith(height: 1.55),
                    ),
                  ],
                  if (user.location.isNotEmpty || user.website.isNotEmpty) ...[
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 14,
                      runSpacing: 6,
                      children: [
                        if (user.location.isNotEmpty)
                          _MetaItem(
                            icon: Icons.place_outlined,
                            text: user.location,
                          ),
                        if (user.website.isNotEmpty)
                          _MetaItem(icon: Icons.link, text: user.website),
                      ],
                    ),
                  ],
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 18,
                    runSpacing: 6,
                    children: [
                      _ProfileStat(
                        label: l10n.t('profile.following'),
                        value: user.followingCount,
                      ),
                      _ProfileStat(
                        label: l10n.t('profile.followers'),
                        value: user.followersCount,
                      ),
                      _ProfileStat(
                        label: l10n.t('profile.posts'),
                        value: user.postsCount,
                      ),
                    ],
                  ),
                  if (mutualFollowing.isNotEmpty) ...[
                    const SizedBox(height: 10),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 6,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: theme.dividerColor),
                      ),
                      child: Row(
                        children: [
                          Icon(
                            Icons.people_outline,
                            size: 14,
                            color: scheme.onSurfaceVariant,
                          ),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              '${l10n.t('profile.mutual_following').replaceAll('{count}', '$mutualFollowingTotal')}: '
                              '${mutualFollowing.map((u) => u.displayName.trim().isEmpty ? u.username : u.displayName).join(', ')}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                                fontFeatures: const [
                                  FontFeature.tabularFigures(),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _MetaItem extends StatelessWidget {
  const _MetaItem({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 15, color: theme.colorScheme.onSurfaceVariant),
        const SizedBox(width: 4),
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 280),
          child: Text(
            text,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
            overflow: TextOverflow.ellipsis,
            maxLines: 1,
          ),
        ),
      ],
    );
  }
}

class _ProfileStat extends StatelessWidget {
  const _ProfileStat({required this.label, required this.value});
  final String label;
  final int value;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.baseline,
      textBaseline: TextBaseline.alphabetic,
      children: [
        AnimatedCount(
          count: value,
          style: theme.textTheme.bodyMedium?.copyWith(
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(width: 4),
        Text(
          label,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      ],
    );
  }
}

class _ProfileAvatar extends StatelessWidget {
  const _ProfileAvatar({
    required this.url,
    required this.id,
    required this.name,
  });
  final String? url;
  final int id;
  final String name;

  @override
  Widget build(BuildContext context) {
    final avatar = AppAvatar(url: url, seed: id, name: name, size: 80);
    if (url == null || url!.trim().isEmpty) return avatar;
    final item = MediaLightboxItem(
      url: url!,
      heroTag: (context, id),
      altText: name,
    );
    return IconButton(
      padding: EdgeInsets.zero,
      tooltip: AppLocalizations.of(context).t('media.open'),
      onPressed: () => showMediaLightbox(context: context, items: [item]),
      icon: AppMotion.reduced(context)
          ? avatar
          : Hero(tag: item.heroTag!, child: avatar),
    );
  }
}
