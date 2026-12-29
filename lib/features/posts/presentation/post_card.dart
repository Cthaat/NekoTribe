import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/utils/ai_conversation_link.dart';
import '../../../shared/format/relative_time.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/motion/like_button.dart';
import '../../../shared/motion/pressable.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/media_lightbox.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/pill_tag.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../media/domain/b13_media_multipart.dart';
import '../../media/presentation/private_attachment_button.dart';
import '../../media/presentation/public_video_player_native.dart'
    if (dart.library.js_interop) '../../media/presentation/public_video_player_web.dart';
import '../data/posts_api.dart';
import '../domain/post_models.dart';
import 'post_poll_card.dart';
import 'post_markdown_body.dart';

part 'post_card_controller.dart';
part 'post_quote_dialog.dart';
part 'post_card_content.dart';
part 'post_card_actions.dart';
part 'post_card_media.dart';

class PostCard extends ConsumerStatefulWidget {
  const PostCard({
    super.key,
    required this.post,
    this.onChanged,
    this.onBookmarkChanged,
    this.onEdited,
    this.onReport,
    this.onDeleted,
    this.onRetweeted,
    this.onRecommendationFeedback,
    this.profilePinned = false,
    this.onChangeProfilePin,
    this.avatarHeroTag,
    this.focused = false,
    this.onOpenLikers,
  });

  final V2Post post;
  final void Function(V2Post updated)? onChanged;
  final ValueChanged<bool>? onBookmarkChanged;
  final void Function(V2Post updated)? onEdited;
  final VoidCallback? onReport;
  final VoidCallback? onDeleted;
  final VoidCallback? onRetweeted;
  final VoidCallback? onRecommendationFeedback;
  final bool profilePinned;
  final ValueChanged<bool>? onChangeProfilePin;
  final String? avatarHeroTag;
  final bool focused;
  final VoidCallback? onOpenLikers;

  @override
  ConsumerState<PostCard> createState() => _PostCardState();
}

class _PostCardState extends _PostCardController with _PostCardContent {
  String _formatDate(BuildContext context, String iso) {
    return formatRelativeTime(iso, locale: Localizations.localeOf(context));
  }

  String _fullDate(BuildContext context, String iso) {
    return formatFullTimestamp(iso, locale: Localizations.localeOf(context));
  }

  Widget _buildPopupMenu(AppLocalizations l10n, Color muted) {
    return SizedBox(
      height: 28,
      width: 28,
      child: PopupMenuButton<String>(
        key: Key('post-more-button-${_post.postId}'),
        padding: EdgeInsets.zero,
        tooltip: l10n.t('common.more'),
        icon: Icon(Icons.more_horiz, size: 18, color: muted),
        onSelected: _handleMenu,
        itemBuilder: (_) => [
          if (widget.onChangeProfilePin != null)
            PopupMenuItem(
              value: widget.profilePinned ? 'profile_unpin' : 'profile_pin',
              child: Text(
                l10n.t(
                  widget.profilePinned
                      ? 'profile.pin.clear'
                      : 'profile.pin.set',
                ),
              ),
            ),
          if (_post.viewerState.canDelete) ...[
            PopupMenuItem(value: 'edit', child: Text(l10n.t('common.edit'))),
            PopupMenuItem(
              value: 'delete',
              child: Text(l10n.t('common.delete')),
            ),
          ],
          PopupMenuItem(value: 'quote', child: Text(l10n.t('post.quote.menu'))),
          PopupMenuItem(
            value: 'not_interested',
            child: Text(l10n.t('post.feedback.not_interested')),
          ),
          PopupMenuItem(
            value: 'show_less',
            child: Text(l10n.t('post.feedback.show_less')),
          ),
          PopupMenuItem(
            value: 'knowledge',
            child: Text(l10n.t('ai.knowledge.title')),
          ),
          PopupMenuItem(value: 'report', child: Text(l10n.t('common.report'))),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final muted = scheme.onSurfaceVariant;
    final displayName = _post.author.displayName.isEmpty
        ? _post.author.username
        : _post.author.displayName;

    Widget avatar = Semantics(
      container: true,
      button: true,
      label: displayName,
      child: Pressable(
        onTap: () => context.push('/users/${_post.author.userId}'),
        child: AppAvatar(
          url: _post.author.avatarUrl,
          size: widget.focused ? 46 : 40,
          name: displayName,
          seed: _post.author.userId,
        ),
      ),
    );
    if (widget.avatarHeroTag != null) {
      avatar = Hero(tag: widget.avatarHeroTag!, child: avatar);
    }

    if (widget.focused) {
      return SurfaceCard(
        radius: AppRadius.card,
        padding: const EdgeInsets.fromLTRB(18, 18, 18, 14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                avatar,
                const SizedBox(width: 12),
                Expanded(
                  child: GestureDetector(
                    onTap: () => context.push('/users/${_post.author.userId}'),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Flexible(
                              child: Text(
                                displayName,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.titleMedium?.copyWith(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            if (_post.author.verified) ...[
                              const SizedBox(width: 4),
                              Icon(
                                Icons.verified,
                                size: 16,
                                color: scheme.primary,
                              ),
                            ],
                          ],
                        ),
                        Text(
                          '@${_post.author.username}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: social.inkTertiary,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                _buildPopupMenu(l10n, muted),
              ],
            ),
            const SizedBox(height: 4),
            ..._buildBodyAndExtras(
              context,
              theme,
              scheme,
              l10n,
              expandPlainText: true,
              bodyFontSize: 17,
            ),
            const SizedBox(height: 12),
            Text(
              _fullDate(context, _post.createdAt),
              style: theme.textTheme.bodySmall?.copyWith(
                color: social.inkTertiary,
              ),
            ),
            const SizedBox(height: 12),
            Divider(height: 1, thickness: 1, color: social.divider),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Wrap(
                spacing: 18,
                runSpacing: 6,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  _StatCountItem(
                    count: _post.stats.retweetsCount,
                    label: l10n.t('post.stats.reposts'),
                  ),
                  Tooltip(
                    message: l10n.t('post.likers.title'),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(6),
                      onTap: widget.onOpenLikers,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 2,
                          vertical: 2,
                        ),
                        child: _StatCountItem(
                          count: _post.stats.likesCount,
                          label: l10n.t('post.stats.likes'),
                        ),
                      ),
                    ),
                  ),
                  _StatCountItem(
                    count: _post.stats.commentsCount,
                    label: l10n.t('post.stats.comments'),
                  ),
                ],
              ),
            ),
            Divider(height: 1, thickness: 1, color: social.divider),
            const SizedBox(height: 6),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4),
              child: _PostCardActions(
                post: _post,
                fullWidth: true,
                onOpen: _openPost,
                onQuote: _quotePost,
                onLike: _toggleLike,
                onBookmark: _toggleBookmark,
              ),
            ),
          ],
        ),
      );
    }

    final tertiaryInk = social.inkTertiary;
    return SurfaceCard(
      radius: AppRadius.card,
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
      onTap: _openPost,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          avatar,
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (widget.profilePinned)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Row(
                      children: [
                        Icon(Icons.push_pin_rounded, size: 13, color: muted),
                        const SizedBox(width: 4),
                        Text(
                          l10n.t('profile.pin.label'),
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: muted,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                  ),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Expanded(
                      child: Row(
                        children: [
                          Flexible(
                            child: Text(
                              displayName,
                              overflow: TextOverflow.ellipsis,
                              maxLines: 1,
                              style: theme.textTheme.bodyMedium?.copyWith(
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                                height: 1.25,
                              ),
                            ),
                          ),
                          if (_post.author.verified) ...[
                            const SizedBox(width: 3),
                            Icon(
                              Icons.verified,
                              size: 15,
                              color: scheme.primary,
                            ),
                          ],
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              '@${_post.author.username}',
                              style: theme.textTheme.bodySmall?.copyWith(
                                fontSize: 13,
                                color: tertiaryInk,
                                height: 1.25,
                              ),
                              overflow: TextOverflow.ellipsis,
                              maxLines: 1,
                            ),
                          ),
                          Text(
                            ' · ',
                            style: theme.textTheme.bodySmall?.copyWith(
                              fontSize: 13,
                              color: tertiaryInk,
                            ),
                          ),
                          Tooltip(
                            message: _fullDate(context, _post.createdAt),
                            child: Text(
                              _formatDate(context, _post.createdAt),
                              style: theme.textTheme.bodySmall?.copyWith(
                                fontSize: 13,
                                color: tertiaryInk,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    _buildPopupMenu(l10n, muted),
                  ],
                ),
                ..._buildBodyAndExtras(
                  context,
                  theme,
                  scheme,
                  l10n,
                  expandPlainText: false,
                  bodyFontSize: 15.5,
                ),
                const SizedBox(height: 8),
                _PostCardActions(
                  post: _post,
                  fullWidth: false,
                  onOpen: _openPost,
                  onQuote: _quotePost,
                  onLike: _toggleLike,
                  onBookmark: _toggleBookmark,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _StatCountItem extends StatelessWidget {
  const _StatCountItem({required this.count, required this.label});

  final int count;
  final String label;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        AnimatedCount(
          count: count,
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
