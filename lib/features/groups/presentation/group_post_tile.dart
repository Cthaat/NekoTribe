part of 'group_detail_screen.dart';

class _GroupPostTile extends StatelessWidget {
  const _GroupPostTile({
    required this.post,
    required this.canWrite,
    required this.onTap,
  });
  final V2GroupPost post;
  final bool canWrite;
  final VoidCallback onTap;

  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.MMMd().add_Hm().format(dt.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    return SurfaceCard(
      padding: const EdgeInsets.all(16),
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              AppAvatar(
                url: post.author.avatarUrl,
                size: 36,
                name: post.author.displayName.isEmpty
                    ? post.author.username
                    : post.author.displayName,
                seed: post.author.userId,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      post.author.displayName.isEmpty
                          ? post.author.username
                          : post.author.displayName,
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      _formatDate(post.createdAt),
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: social.inkTertiary,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
              if (post.isPinned)
                Padding(
                  padding: const EdgeInsets.only(left: 4),
                  child: Icon(
                    Icons.push_pin_outlined,
                    size: 15,
                    color: theme.colorScheme.primary,
                  ),
                ),
              if (post.isAnnouncement)
                Padding(
                  padding: const EdgeInsets.only(left: 4),
                  child: Icon(
                    Icons.campaign_outlined,
                    size: 16,
                    color: theme.colorScheme.primary,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 10),
          if (post.markdown case final source?)
            PostMarkdownBody(source: source)
          else
            Text(
              post.content,
              style: theme.textTheme.bodyMedium?.copyWith(height: 1.6),
            ),
          ContentLinkPreview(content: post.content, markdown: post.markdown),
          if (post.poll case final poll?)
            PostPollCard(
              key: ValueKey((post.groupId, post.postId, poll.pollId)),
              groupId: post.groupId,
              postId: post.postId,
              poll: poll,
              canWrite: canWrite,
            ),
          if (post.mediaUrls.isNotEmpty) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: post.mediaUrls
                  .map(
                    (url) => ClipRRect(
                      borderRadius: BorderRadius.circular(AppRadius.inner),
                      child: AppMediaImage(
                        url: url,
                        width: 120,
                        height: 120,
                        borderRadius: BorderRadius.zero,
                      ),
                    ),
                  )
                  .toList(),
            ),
          ],
          const SizedBox(height: 10),
          DefaultTextStyle(
            style: theme.textTheme.bodySmall!.copyWith(
              color: social.inkTertiary,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
            child: Row(
              children: [
                Icon(
                  Icons.favorite_border,
                  size: 14,
                  color: social.inkTertiary,
                ),
                if (post.likesCount > 0) ...[
                  const SizedBox(width: 4),
                  Text('${post.likesCount}'),
                ],
                const SizedBox(width: 16),
                Icon(
                  Icons.mode_comment_outlined,
                  size: 14,
                  color: social.inkTertiary,
                ),
                if (post.commentsCount > 0) ...[
                  const SizedBox(width: 4),
                  Text('${post.commentsCount}'),
                ],
                const SizedBox(width: 16),
                Icon(
                  Icons.visibility_outlined,
                  size: 14,
                  color: social.inkTertiary,
                ),
                if (post.viewsCount > 0) ...[
                  const SizedBox(width: 4),
                  Text('${post.viewsCount}'),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
