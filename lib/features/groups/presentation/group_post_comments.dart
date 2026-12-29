part of 'group_post_detail_screen.dart';

mixin _GroupPostComments on _GroupPostDetailController {
  Widget _buildCommentComposer(AppLocalizations l10n, ThemeData theme) {
    final target = _replyTarget;
    return Container(
      decoration: BoxDecoration(
        color: theme.scaffoldBackgroundColor,
        border: Border(top: BorderSide(color: theme.dividerColor)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (target != null)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        '${l10n.t('chat.replying_to')} @${target.author.username}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    IconButton(
                      onPressed: _submittingComment
                          ? null
                          : () => setState(() => _replyTarget = null),
                      tooltip: l10n.t('chat.cancel_reply'),
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _commentController,
                      focusNode: _commentFocus,
                      enabled: !_submittingComment,
                      onChanged: (_) => setState(() {}),
                      decoration: InputDecoration(
                        hintText: l10n.t('common.comment'),
                        isDense: true,
                        errorText:
                            utf8.encode(_commentController.text.trim()).length >
                                1000
                            ? l10n.t('group.comment_too_long')
                            : null,
                      ),
                      onSubmitted: (_) => _submitComment(),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton(
                    onPressed:
                        _submittingComment ||
                            _commentController.text.trim().isEmpty
                        ? null
                        : _submitComment,
                    icon: const Icon(Icons.send_rounded),
                    tooltip: l10n.t('common.post'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  List<Widget> _buildComments(AppLocalizations l10n) => [
    if (widget.commentId != null)
      TextButton(
        onPressed: () => context.replace(
          groupPostLocation((
            groupId: _group!.groupId,
            postId: widget.postId,
            commentId: null,
          )),
        ),
        child: Text(l10n.t('ai.knowledge.all_comments')),
      )
    else
      Wrap(
        spacing: 12,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(l10n.t('group.comment_order.label')),
          DropdownButton<String>(
            key: const Key('group-comment-order'),
            value: _commentSort,
            onChanged: (sort) {
              if (sort == null || sort == _commentSort) {
                return;
              }
              setState(() => _commentSort = sort);
              _readComments();
            },
            items: [
              for (final sort in ['newest', 'oldest', 'popular'])
                DropdownMenuItem(
                  value: sort,
                  child: Text(l10n.t('group.comment_order.$sort')),
                ),
            ],
          ),
        ],
      ),
    if (_loadingComments)
      const Center(child: CircularProgressIndicator())
    else if (_commentsError != null)
      ErrorView(error: _commentsError!, onRetry: _readComments)
    else if (_comments.isEmpty)
      Padding(
        padding: const EdgeInsets.all(24),
        child: EmptyView(
          message: l10n.t(
            widget.commentId == null
                ? 'feed.empty'
                : 'ai.knowledge.cited_comment_missing',
          ),
        ),
      )
    else
      for (final comment in _comments)
        _CommentTile(
          comment: comment,
          onLike: () => _toggleCommentLike(comment),
          onReply: _canComment && !_submittingComment
              ? () => _replyTo(comment)
              : null,
          onDelete: comment.canDeleteByMe
              ? () => _deleteComment(comment)
              : null,
        ),
    if (_commentsHasNext)
      Padding(
        padding: const EdgeInsets.only(top: 8),
        child: Center(
          child: TextButton(
            key: const Key('group-post-comments-load-more'),
            onPressed: _loadingMoreComments
                ? null
                : () => _readComments(append: true),
            child: _loadingMoreComments
                ? const SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text(l10n.t('common.more')),
          ),
        ),
      ),
  ];
}

class _CommentTile extends StatelessWidget {
  const _CommentTile({
    required this.comment,
    required this.onLike,
    this.onReply,
    this.onDelete,
  });
  final V2GroupComment comment;
  final VoidCallback onLike;
  final VoidCallback? onReply;
  final VoidCallback? onDelete;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          AppAvatar(url: comment.author.avatarUrl, size: 36),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  comment.author.displayName.isEmpty
                      ? comment.author.username
                      : comment.author.displayName,
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 2),
                if (comment.replyToUser case final user?)
                  Text(
                    '${l10n.t('chat.replying_to')} @${user.username}',
                    style: theme.textTheme.labelMedium,
                  ),
                Text(comment.content, style: theme.textTheme.bodyMedium),
                const SizedBox(height: 4),
                Row(
                  children: [
                    Semantics(
                      container: true,
                      button: true,
                      label: l10n.t(
                        comment.isLikedByMe ? 'common.unlike' : 'common.like',
                      ),
                      child: InkWell(
                        onTap: onLike,
                        borderRadius: BorderRadius.circular(8),
                        child: Padding(
                          padding: const EdgeInsets.all(4),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                comment.isLikedByMe
                                    ? Icons.favorite
                                    : Icons.favorite_border,
                                size: 14,
                                color: comment.isLikedByMe
                                    ? const Color(0xFFE0245E)
                                    : theme.colorScheme.onSurfaceVariant,
                              ),
                              const SizedBox(width: 4),
                              Text(
                                '${comment.likesCount}',
                                style: theme.textTheme.bodySmall?.copyWith(
                                  color: comment.isLikedByMe
                                      ? const Color(0xFFE0245E)
                                      : theme.colorScheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          if (onReply != null)
            IconButton(
              tooltip: l10n.t('post.comment.reply'),
              icon: const Icon(Icons.reply, size: 18),
              onPressed: onReply,
            ),
          if (onDelete != null)
            IconButton(
              tooltip: l10n.t('common.delete'),
              color: theme.colorScheme.onSurfaceVariant,
              icon: const Icon(Icons.delete_outline, size: 18),
              onPressed: onDelete,
            ),
        ],
      ),
    );
  }
}
