part of 'post_detail_screen.dart';

class _PostCommentList extends StatelessWidget {
  const _PostCommentList({
    required this.comments,
    required this.pending,
    required this.error,
    required this.hasNext,
    required this.cited,
    required this.pendingLikes,
    required this.onRetry,
    required this.onReply,
    required this.onLike,
    required this.onDelete,
  });

  final List<V2Comment> comments;
  final bool pending;
  final Object? error;
  final bool hasNext;
  final bool cited;
  final Set<int> pendingLikes;
  final VoidCallback onRetry;
  final ValueChanged<V2Comment>? onReply;
  final ValueChanged<V2Comment> onLike;
  final ValueChanged<V2Comment>? onDelete;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return SliverPadding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
      sliver: SliverList.builder(
        itemCount:
            1 +
            (comments.isEmpty ? (hasNext ? 0 : 1) : comments.length) +
            (hasNext ? 1 : 0),
        itemBuilder: (context, index) {
          if (index == 0) {
            return Padding(
              padding: const EdgeInsets.fromLTRB(4, 14, 4, 8),
              child: Row(
                children: [
                  Text(
                    l10n.t('post.stats.comments'),
                    style: theme.textTheme.labelLarge?.copyWith(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                  if (comments.isNotEmpty) ...[
                    const SizedBox(width: 6),
                    Text(
                      '· ${comments.length}',
                      style: theme.textTheme.labelMedium?.copyWith(
                        color: social.inkTertiary,
                      ),
                    ),
                  ],
                ],
              ),
            );
          }

          if (pending) {
            return const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            );
          }
          if (error case final failure?) {
            return ErrorView(error: failure, onRetry: onRetry);
          }
          if (comments.isEmpty) {
            if (!hasNext) {
              return Padding(
                padding: const EdgeInsets.all(24),
                child: EmptyView(
                  message: l10n.t(
                    !cited
                        ? 'post.comments.empty'
                        : 'ai.knowledge.cited_comment_missing',
                  ),
                ),
              );
            }
            return const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            );
          }

          final contentIndex = index - 1;
          if (contentIndex < comments.length) {
            final c = comments[contentIndex];
            final tile = _CommentTile(
              comment: c,
              isNestedReply: c.parentCommentId != null,
              onReply: onReply == null ? null : () => onReply!(c),
              onLike: pendingLikes.contains(c.commentId)
                  ? null
                  : () => onLike(c),
              canDelete: c.canDelete,
              onDelete: c.canDelete && onDelete != null
                  ? () => onDelete!(c)
                  : null,
            );
            if (contentIndex < 8) {
              return StaggeredEntrance(index: contentIndex, child: tile);
            }
            return tile;
          }

          return const Padding(
            padding: EdgeInsets.all(24),
            child: Center(child: CircularProgressIndicator()),
          );
        },
      ),
    );
  }
}

class _CommentTile extends StatelessWidget {
  const _CommentTile({
    required this.comment,
    this.isNestedReply = false,
    this.onLike,
    this.onReply,
    required this.canDelete,
    this.onDelete,
  });
  final V2Comment comment;
  final bool isNestedReply;
  final VoidCallback? onLike;
  final VoidCallback? onReply;
  final VoidCallback? onDelete;
  final bool canDelete;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final l10n = AppLocalizations.of(context);
    final displayName = comment.author.displayName.isEmpty
        ? comment.author.username
        : comment.author.displayName;
    final locale = Localizations.localeOf(context);

    final card = SurfaceCard(
      radius: AppRadius.card,
      padding: const EdgeInsets.fromLTRB(16, 14, 12, 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          AppAvatar(
            url: comment.author.avatarUrl,
            size: 36,
            name: displayName,
            seed: comment.author.userId,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        displayName,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        '@${comment.author.username}',
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: social.inkTertiary,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Text(
                      ' · ',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: social.inkTertiary,
                      ),
                    ),
                    Tooltip(
                      message: formatFullTimestamp(
                        comment.createdAt,
                        locale: locale,
                      ),
                      child: Text(
                        formatRelativeTime(comment.createdAt, locale: locale),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: social.inkTertiary,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  comment.content,
                  style: theme.textTheme.bodyMedium?.copyWith(height: 1.60),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Tooltip(
                      message: l10n.t(
                        comment.isLiked ? 'common.unlike' : 'common.like',
                      ),
                      child: InkWell(
                        borderRadius: BorderRadius.circular(999),
                        onTap: onLike,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 6,
                            vertical: 4,
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                comment.isLiked
                                    ? Icons.favorite
                                    : Icons.favorite_border,
                                size: 17,
                                color: comment.isLiked
                                    ? social.like
                                    : scheme.onSurfaceVariant,
                              ),
                              if (comment.likesCount > 0) ...[
                                const SizedBox(width: 4),
                                AnimatedCount(
                                  count: comment.likesCount,
                                  hideZero: true,
                                  style: theme.textTheme.labelMedium?.copyWith(
                                    color: comment.isLiked
                                        ? social.like
                                        : scheme.onSurfaceVariant,
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ),
                    IconButton(
                      onPressed: onReply,
                      tooltip: l10n.t('post.comment.reply'),
                      visualDensity: VisualDensity.compact,
                      icon: Icon(
                        Icons.reply,
                        size: 17,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          if (canDelete)
            IconButton(
              tooltip: l10n.t('common.delete'),
              visualDensity: VisualDensity.compact,
              icon: Icon(
                Icons.delete_outline,
                size: 18,
                color: scheme.onSurfaceVariant,
              ),
              onPressed: onDelete,
            ),
        ],
      ),
    );

    if (!isNestedReply) {
      return Padding(padding: const EdgeInsets.only(bottom: 10), child: card);
    }

    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 0, 0, 10),
      child: IntrinsicHeight(
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Container(
              width: 2,
              margin: const EdgeInsets.symmetric(vertical: 6),
              decoration: BoxDecoration(
                color: scheme.surfaceContainerHigh,
                borderRadius: BorderRadius.circular(999),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(child: card),
          ],
        ),
      ),
    );
  }
}
