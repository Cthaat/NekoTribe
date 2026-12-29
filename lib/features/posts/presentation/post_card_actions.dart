part of 'post_card.dart';

class _PostCardActions extends StatelessWidget {
  const _PostCardActions({
    required this.post,
    required this.fullWidth,
    required this.onOpen,
    required this.onQuote,
    required this.onLike,
    required this.onBookmark,
  });

  final V2Post post;
  final bool fullWidth;
  final VoidCallback onOpen;
  final VoidCallback onQuote;
  final VoidCallback onLike;
  final VoidCallback onBookmark;

  @override
  Widget build(BuildContext context) {
    final iconSize = fullWidth ? 21.0 : 18.0;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final bookmarkLabel = l10n.t(
      post.viewerState.isBookmarked ? 'common.unbookmark' : 'common.bookmark',
    );
    return Row(
      mainAxisAlignment: fullWidth
          ? MainAxisAlignment.spaceBetween
          : MainAxisAlignment.start,
      children: [
        _ActionButton(
          icon: Icons.chat_bubble_outline,
          label: l10n.t('common.comment'),
          iconSize: iconSize,
          count: fullWidth ? null : post.stats.commentsCount,
          hideZero: !fullWidth,
          activeColor: scheme.primary,
          onTap: onOpen,
        ),
        if (!fullWidth) const SizedBox(width: 20),
        _ActionButton(
          key: Key('post-retweet-button-${post.postId}'),
          icon: Icons.repeat_rounded,
          label: l10n.t('post.quote.menu'),
          iconSize: iconSize,
          count: fullWidth ? null : post.stats.retweetsCount,
          hideZero: !fullWidth,
          activeColor: social.repost,
          onTap: onQuote,
        ),
        if (!fullWidth) const SizedBox(width: 20),
        Semantics(
          button: true,
          label: l10n.t(
            post.viewerState.isLiked ? 'common.unlike' : 'common.like',
          ),
          child: SocialLikeButton(
            liked: post.viewerState.isLiked,
            count: post.stats.likesCount,
            iconSize: iconSize,
            showZero: false,
            onTap: onLike,
          ),
        ),
        if (!fullWidth) const Spacer(),
        _ActionButton(
          icon: post.viewerState.isBookmarked
              ? Icons.bookmark
              : Icons.bookmark_border,
          label: bookmarkLabel,
          iconSize: iconSize,
          count: null,
          active: post.viewerState.isBookmarked,
          activeColor: social.bookmark,
          onTap: onBookmark,
        ),
      ],
    );
  }
}

class _ActionButton extends StatefulWidget {
  const _ActionButton({
    super.key,
    required this.icon,
    required this.label,
    required this.count,
    required this.onTap,
    this.active = false,
    this.activeColor,
    this.iconSize = 18,
    this.hideZero = false,
  });

  final IconData icon;
  final String label;
  final int? count;
  final VoidCallback onTap;
  final bool active;
  final Color? activeColor;
  final double iconSize;
  final bool hideZero;

  @override
  State<_ActionButton> createState() => _ActionButtonState();
}

class _ActionButtonState extends State<_ActionButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final accent = widget.activeColor ?? theme.colorScheme.primary;
    final color = widget.active
        ? accent
        : (_hovered ? accent : theme.colorScheme.onSurfaceVariant);
    final count = widget.count;
    final showCount = count != null && !(widget.hideZero && count <= 0);

    return Semantics(
      container: true,
      button: true,
      label: widget.label,
      child: Tooltip(
        excludeFromSemantics: true,
        message: widget.label,
        child: MouseRegion(
          cursor: SystemMouseCursors.click,
          onEnter: (_) => setState(() => _hovered = true),
          onExit: (_) => setState(() => _hovered = false),
          child: Pressable(
            scale: 0.92,
            haptic: HapticKind.selection,
            onTap: widget.onTap,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  AnimatedContainer(
                    duration: AppMotion.fastOf(context),
                    curve: AppMotion.curveOf(context),
                    width: 28,
                    height: 28,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: _hovered
                          ? accent.withValues(alpha: 0.10)
                          : Colors.transparent,
                    ),
                    alignment: Alignment.center,
                    child: SpringPop(
                      value: widget.active,
                      child: Icon(
                        widget.icon,
                        size: widget.iconSize,
                        color: color,
                      ),
                    ),
                  ),
                  if (showCount) ...[
                    const SizedBox(width: 2),
                    AnimatedCount(
                      count: count,
                      hideZero: widget.hideZero,
                      style: theme.textTheme.labelMedium?.copyWith(
                        color: color,
                        fontWeight: widget.active
                            ? FontWeight.w600
                            : FontWeight.w500,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
