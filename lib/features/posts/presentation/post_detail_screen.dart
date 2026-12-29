import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/format/relative_time.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../ai/presentation/ai_writing_screen.dart';
import '../../ai/presentation/b23_ai_reading_sheets.dart';
import '../data/b21_bookmarks_revisions_api.dart';
import '../domain/post_draft_metadata.dart';
import '../domain/post_models.dart';
import 'b21_bookmark_collections_bar.dart';
import 'b21_post_revisions_sheet.dart';
import 'post_card.dart';
import 'post_likers_screen.dart';
import 'compose_post_screen.dart';
import 'report_dialog.dart';

part 'post_detail_controller.dart';
part 'discussion_summary_controller.dart';
part 'post_related_tabs.dart';
part 'post_comment_list.dart';
part 'post_thread_entry.dart';

class PostDetailScreen extends ConsumerStatefulWidget {
  const PostDetailScreen({
    super.key,
    required this.postId,
    this.commentId,
    this.b21EnabledOverride,
  });
  final int postId;
  final int? commentId;
  final bool? b21EnabledOverride;

  @override
  ConsumerState<PostDetailScreen> createState() => _PostDetailScreenState();
}

class _PostDetailScreenState extends _PostDetailController
    with _DiscussionSummaryController {
  @override
  Widget build(BuildContext context) {
    final signedIn = ref.watch(
      authSessionProvider.select((session) => session.isAuthenticated),
    );
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    final bottomInset = MediaQuery.paddingOf(context).bottom;
    final showComposer =
        !_commentsPending &&
        _commentsError == null &&
        (widget.commentId == null || _replyTarget != null);
    final showRelatedPosts = signedIn && widget.commentId == null;
    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      resizeToAvoidBottomInset: false,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(),
        title: Text(l10n.t('post.title')),
        actions:
            _b21Enabled &&
                signedIn &&
                _post != null &&
                _post!.postId == widget.postId
            ? [
                IconButton(
                  key: const Key('b21-open-collections-button'),
                  tooltip: l10n.t('b21.collections.picker_button'),
                  icon: const Icon(Icons.create_new_folder_outlined),
                  onPressed: () {
                    final post = _post;
                    if (!_active || post == null) return;
                    showB21CollectionPickerSheet(
                      context: context,
                      postId: post.postId,
                      onBookmarkStateChanged: (bookmarked) {
                        if (!_active || bookmarked == null || _post == null) {
                          return;
                        }
                        setState(() {
                          _post = _post!.copyWith(
                            viewerState: _post!.viewerState.copyWith(
                              isBookmarked: bookmarked,
                            ),
                          );
                        });
                      },
                    );
                  },
                ),
                IconButton(
                  key: const Key('b21-open-revisions-button'),
                  tooltip: l10n.t('b21.revisions.button'),
                  icon: const Icon(Icons.history_rounded),
                  onPressed: () {
                    final post = _post;
                    if (!_active || post == null) return;
                    showB21PostRevisionsSheet(
                      context: context,
                      postId: post.postId,
                    );
                  },
                ),
              ]
            : null,
      ),
      body: _expired
          ? Center(child: Text(l10n.t('visibility.sessionChanged')))
          : _loading
          ? const LoadingView()
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : _post == null
          ? EmptyView(message: l10n.t('feed.empty'))
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: AnimatedPadding(
                  duration: AppMotion.resolve(context, AppMotion.glide),
                  curve: AppMotion.glideCurve,
                  padding: EdgeInsets.only(
                    bottom: MediaQuery.viewInsetsOf(context).bottom,
                  ),
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      NotificationListener<ScrollNotification>(
                        onNotification: (n) {
                          if (n.depth == 0 && n.metrics.axis == Axis.vertical) {
                            final maxExtent = n.metrics.maxScrollExtent;
                            final next = maxExtent > 160
                                ? (n.metrics.pixels / maxExtent).clamp(0.0, 1.0)
                                : 0.0;
                            if ((next - _readProgress.value).abs() > 0.004) {
                              _readProgress.value = next;
                            }
                          }
                          if (n.metrics.pixels >=
                              n.metrics.maxScrollExtent - 200) {
                            _loadMore();
                          }
                          return false;
                        },
                        child: CustomScrollView(
                          slivers: [
                            PinnedHeaderSliver(
                              child: SizedBox(height: topInset),
                            ),
                            if (widget.commentId != null)
                              SliverToBoxAdapter(
                                child: TextButton(
                                  onPressed: () => context.replace(
                                    '/posts/${widget.postId}',
                                  ),
                                  child: Text(
                                    l10n.t('ai.knowledge.all_comments'),
                                  ),
                                ),
                              ),
                            SliverPadding(
                              padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                              sliver: SliverToBoxAdapter(
                                child: Builder(
                                  builder: (context) {
                                    final card = PostCard(
                                      post: _post!,
                                      focused: true,
                                      avatarHeroTag:
                                          'avatar-${_post!.postId}-${_post!.author.userId}',
                                      onOpenLikers:
                                          signedIn &&
                                              _post!.postId == widget.postId
                                          ? () => Navigator.of(context)
                                                .push<void>(
                                                  MaterialPageRoute<void>(
                                                    builder: (_) =>
                                                        PostLikersScreen(
                                                          postId: widget.postId,
                                                        ),
                                                  ),
                                                )
                                          : null,
                                      onRetweeted: () {
                                        if (_showRetweets) {
                                          _loadRelatedPosts(reset: true);
                                        }
                                      },
                                      onChanged: (p) {
                                        if (_active) setState(() => _post = p);
                                      },
                                      onDeleted: _leaveDeletedPost,
                                      onReport: () {
                                        final post = _post;
                                        if (!_active || post == null) return;
                                        showReportDialog(
                                          context,
                                          ref,
                                          targetType: 'post',
                                          targetId: post.postId,
                                        );
                                      },
                                    );
                                    if (!signedIn ||
                                        _post!.postId != widget.postId) {
                                      return card;
                                    }
                                    final readingEnabled =
                                        showRelatedPosts &&
                                        ref.watch(b23AiReadingEnabledProvider);
                                    return Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        card,
                                        if (showRelatedPosts)
                                          _PostThreadEntry(
                                            post: _post!,
                                            summaryPending: _summaryPending,
                                            onCompose: _openCompose,
                                            onSummarize: _openDiscussionSummary,
                                            onTranslate: readingEnabled
                                                ? () => showB23TranslateSheet(
                                                    context: context,
                                                    text: _post!.content,
                                                  )
                                                : null,
                                            onPostSummary: readingEnabled
                                                ? () => showB23PostSummarySheet(
                                                    context: context,
                                                    postId: _post!.postId,
                                                  )
                                                : null,
                                          ),
                                      ],
                                    );
                                  },
                                ),
                              ),
                            ),
                            if (showRelatedPosts)
                              SliverPersistentHeader(
                                pinned: true,
                                delegate: _RelatedTabsDelegate(
                                  showRetweets: _showRetweets,
                                  repliesLabel: l10n.t('post.replies.title'),
                                  repostsLabel: l10n.t('post.reposts.title'),
                                  onSelect: _selectRelatedPosts,
                                ),
                              ),
                            if (showRelatedPosts)
                              SliverPadding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                ),
                                sliver: SliverList.builder(
                                  itemCount: _relatedPosts.length + 1,
                                  itemBuilder: (context, index) {
                                    if (index == _relatedPosts.length) {
                                      return _relatedFooter(l10n);
                                    }
                                    final reply = _relatedPosts[index];
                                    return Padding(
                                      key: ValueKey(reply.postId),
                                      padding: const EdgeInsets.only(
                                        bottom: 10,
                                      ),
                                      child: PostCard(
                                        post: reply,
                                        onChanged: (updated) {
                                          if (!_active) return;
                                          setState(() {
                                            _relatedPosts = [
                                              for (final post in _relatedPosts)
                                                if (post.postId ==
                                                    updated.postId)
                                                  updated
                                                else
                                                  post,
                                            ];
                                          });
                                        },
                                        onDeleted: () {
                                          if (_active) {
                                            _loadRelatedPosts(reset: true);
                                          }
                                        },
                                        onReport: () {
                                          if (!_active) return;
                                          showReportDialog(
                                            context,
                                            ref,
                                            targetType: 'post',
                                            targetId: reply.postId,
                                          );
                                        },
                                      ),
                                    );
                                  },
                                ),
                              ),
                            _PostCommentList(
                              comments: _comments,
                              pending: _commentsPending,
                              error: _commentsError,
                              hasNext: _hasNext,
                              cited: widget.commentId != null,
                              pendingLikes: _pendingCommentLikes,
                              onRetry: _loadComments,
                              onReply: _sendingComment ? null : _replyToComment,
                              onLike: _toggleCommentLike,
                              onDelete: _deletingComment
                                  ? null
                                  : _deleteComment,
                            ),
                            SliverPadding(
                              padding: EdgeInsets.only(
                                bottom: showComposer
                                    ? math.max(
                                        108 + bottomInset,
                                        _composerHeight,
                                      )
                                    : bottomInset,
                              ),
                            ),
                          ],
                        ),
                      ),
                      Positioned(
                        top: topInset,
                        left: 0,
                        right: 0,
                        child: IgnorePointer(
                          child: ValueListenableBuilder<double>(
                            valueListenable: _readProgress,
                            builder: (context, value, _) {
                              if (value <= 0.01) {
                                return const SizedBox.shrink();
                              }
                              return SizedBox(
                                height: 2,
                                child: FractionallySizedBox(
                                  alignment: Alignment.centerLeft,
                                  widthFactor: value,
                                  child: ColoredBox(
                                    color: scheme.primary.withValues(
                                      alpha: 0.85,
                                    ),
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
                      ),
                      if (showComposer)
                        _buildReplyComposer(l10n, theme, scheme),
                    ],
                  ),
                ),
              ),
            ),
    );
  }

  Widget _buildReplyComposer(
    AppLocalizations l10n,
    ThemeData theme,
    ColorScheme scheme,
  ) {
    return Align(
      alignment: Alignment.bottomCenter,
      child: measureGlassOverlay(
        SafeArea(
          top: false,
          child: LiquidGlassSurface(
            preset: LiquidGlassPreset.floatingIsland,
            borderRadius: BorderRadius.circular(AppRadius.canvas),
            margin: const EdgeInsets.fromLTRB(12, 6, 12, 12),
            padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (_replyTarget != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            '${l10n.t('chat.replying_to')} @${_replyTarget!.author.username}',
                            style: theme.textTheme.labelMedium?.copyWith(
                              color: scheme.primary,
                              fontWeight: FontWeight.w600,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        IconButton(
                          onPressed: _sendingComment
                              ? null
                              : () => setState(() => _replyTarget = null),
                          tooltip: l10n.t('common.cancel'),
                          visualDensity: VisualDensity.compact,
                          icon: const Icon(Icons.close, size: 16),
                        ),
                      ],
                    ),
                  ),
                Builder(
                  builder: (context) {
                    final composerRow = Row(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        Expanded(
                          child: TextField(
                            controller: _replyController,
                            enabled: !_sendingComment,
                            minLines: 1,
                            maxLines: 5,
                            decoration: InputDecoration(
                              hintText: l10n.t('post.reply_placeholder'),
                              isDense: true,
                              filled: false,
                              contentPadding: const EdgeInsets.symmetric(
                                horizontal: 4,
                                vertical: 8,
                              ),
                              border: InputBorder.none,
                              enabledBorder: InputBorder.none,
                              focusedBorder: InputBorder.none,
                            ),
                            textInputAction: TextInputAction.send,
                            onSubmitted: (_) => _submitReply(),
                          ),
                        ),
                        const SizedBox(width: 8),
                        ValueListenableBuilder<TextEditingValue>(
                          valueListenable: _replyController,
                          builder: (context, value, _) {
                            final hasText = value.text.trim().isNotEmpty;
                            return AnimatedScale(
                              scale: hasText ? 1.0 : 0.92,
                              duration: AppMotion.fastOf(context),
                              curve: AppMotion.curveOf(context),
                              child: IconButton.filled(
                                onPressed: _sendingComment || !hasText
                                    ? null
                                    : _submitReply,
                                tooltip: l10n.t('common.post'),
                                style: IconButton.styleFrom(
                                  fixedSize: const Size(38, 38),
                                ),
                                icon: const Icon(Icons.send_rounded, size: 18),
                              ),
                            );
                          },
                        ),
                      ],
                    );
                    if (AppMotion.reduced(context)) {
                      return composerRow;
                    }
                    return AnimatedSize(
                      duration: AppMotion.baseOf(context),
                      curve: AppMotion.curveOf(context),
                      child: composerRow,
                    );
                  },
                ),
              ],
            ),
          ),
        ),
        (height) {
          if (_composerHeight != height) {
            setState(() => _composerHeight = height);
          }
        },
      ),
    );
  }

  Widget _relatedFooter(AppLocalizations l10n) {
    if (_relatedPending) {
      return const Padding(
        padding: EdgeInsets.all(16),
        child: Center(child: CircularProgressIndicator()),
      );
    }
    final error = _relatedError;
    if (error != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(ErrorView.describe(context, error)),
            TextButton(
              onPressed: () => _loadRelatedPosts(reset: !_relatedHasNext),
              child: Text(l10n.t('common.retry')),
            ),
          ],
        ),
      );
    }
    if (_relatedHasNext) {
      return TextButton(
        onPressed: _loadRelatedPosts,
        child: Text(
          l10n.t(_showRetweets ? 'post.reposts.more' : 'post.replies.more'),
        ),
      );
    }
    if (_relatedPosts.isEmpty && !_relatedSelected) {
      return const SizedBox.shrink();
    }
    return _relatedPosts.isEmpty
        ? Padding(
            padding: const EdgeInsets.fromLTRB(4, 2, 4, 12),
            child: Text(
              l10n.t(
                _showRetweets ? 'post.reposts.empty' : 'post.replies.empty',
              ),
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: SocialColors.of(context).inkTertiary,
              ),
            ),
          )
        : const SizedBox.shrink();
  }
}
