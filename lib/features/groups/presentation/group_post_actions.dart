part of 'group_post_detail_screen.dart';

class _GroupPostActions extends StatelessWidget {
  const _GroupPostActions({
    required this.post,
    required this.pending,
    required this.onLike,
    required this.onBookmark,
  });
  final V2GroupPost post;
  final bool pending;
  final VoidCallback onLike;
  final VoidCallback onBookmark;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Row(
      children: [
        _PostMetric(
          icon: post.isLikedByMe ? Icons.favorite : Icons.favorite_border,
          label: '${post.likesCount}',
          semanticLabel: l10n.t(
            post.isLikedByMe ? 'common.unlike' : 'common.like',
          ),
          active: post.isLikedByMe,
          activeColor: const Color(0xFFE0245E),
          onTap: pending ? null : onLike,
        ),
        const SizedBox(width: 20),
        _PostMetric(
          icon: Icons.mode_comment_outlined,
          label: '${post.commentsCount}',
          semanticLabel: l10n.t('post.stats.comments'),
        ),
        const SizedBox(width: 20),
        _PostMetric(
          icon: post.isBookmarkedByMe ? Icons.bookmark : Icons.bookmark_border,
          label: l10n.t(
            post.isBookmarkedByMe ? 'common.unbookmark' : 'common.bookmark',
          ),
          semanticLabel: l10n.t(
            post.isBookmarkedByMe ? 'common.unbookmark' : 'common.bookmark',
          ),
          active: post.isBookmarkedByMe,
          activeColor: theme.colorScheme.primary,
          onTap: pending ? null : onBookmark,
        ),
        const SizedBox(width: 20),
        _PostMetric(
          icon: Icons.visibility_outlined,
          label: '${post.viewsCount}',
          semanticLabel: l10n.t('post.stats.views'),
        ),
      ],
    );
  }
}

class _PostMetric extends StatelessWidget {
  const _PostMetric({
    required this.icon,
    required this.label,
    required this.semanticLabel,
    this.onTap,
    this.active = false,
    this.activeColor,
  });
  final IconData icon;
  final String label;
  final String semanticLabel;
  final VoidCallback? onTap;
  final bool active;
  final Color? activeColor;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final color = active
        ? (activeColor ?? theme.colorScheme.primary)
        : theme.colorScheme.onSurfaceVariant;
    final content = Padding(
      padding: const EdgeInsets.all(AppGap.xs),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 18, color: color),
          const SizedBox(width: 6),
          Text(label, style: theme.textTheme.bodySmall?.copyWith(color: color)),
        ],
      ),
    );
    return Semantics(
      label: semanticLabel,
      button: onTap != null,
      child: onTap == null
          ? content
          : InkWell(
              onTap: onTap,
              borderRadius: BorderRadius.circular(AppRadius.sm),
              child: content,
            ),
    );
  }
}
