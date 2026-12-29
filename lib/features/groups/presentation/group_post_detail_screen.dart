import 'dart:convert';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../core/network/api_exception.dart';
import '../../../core/utils/group_post_link.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../ai/presentation/ai_writing_screen.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../posts/domain/post_draft_metadata.dart';
import '../../posts/presentation/post_poll_card.dart';
import '../../posts/presentation/post_markdown_body.dart';
import '../domain/group_models.dart';

part 'group_post_detail_controller.dart';
part 'group_post_summary_controller.dart';
part 'group_post_actions.dart';
part 'group_post_comments.dart';

class GroupPostDetailScreen extends ConsumerStatefulWidget {
  const GroupPostDetailScreen({
    super.key,
    this.slug,
    this.groupId,
    required this.postId,
    this.commentId,
  }) : assert((slug == null) != (groupId == null));

  final String? slug;
  final int? groupId;
  final int postId;
  final int? commentId;

  @override
  ConsumerState<GroupPostDetailScreen> createState() =>
      _GroupPostDetailScreenState();
}

class _GroupPostDetailScreenState extends _GroupPostDetailController
    with _GroupPostSummaryController, _GroupPostComments {
  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final signedIn = ref.watch(
      authSessionProvider.select((session) => session.isAuthenticated),
    );
    return Scaffold(
      appBar: AppBar(
        title: Text(
          _group?.name ?? l10n.t('group.group'),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        actions: [
          if (signedIn && _canSummarizeDiscussion)
            IconButton(
              tooltip: l10n.t('ai.writing.summarize_post'),
              icon: _summaryPending
                  ? const SizedBox.square(
                      dimension: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.auto_awesome_outlined),
              onPressed: _summaryPending ? null : _summarizeDiscussion,
            ),
          if (!_expired && !_loading && _error == null && _post != null)
            IconButton(
              tooltip: l10n.t('group.share_post'),
              icon: const Icon(Icons.share_outlined),
              onPressed: _sharePost,
            ),
        ],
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
                child: Column(
                  children: [
                    Expanded(
                      child: RefreshIndicator(
                        onRefresh: _load,
                        child: ListView(
                          padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
                          children: [
                            Row(
                              children: [
                                AppAvatar(
                                  url: _post!.author.avatarUrl,
                                  size: 44,
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        _post!.author.displayName.isEmpty
                                            ? _post!.author.username
                                            : _post!.author.displayName,
                                        style: theme.textTheme.titleSmall
                                            ?.copyWith(
                                              fontWeight: FontWeight.w700,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      Text(
                                        _formatDate(_post!.createdAt),
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant,
                                            ),
                                      ),
                                    ],
                                  ),
                                ),
                                IconButton(
                                  tooltip: _post!.isPinned
                                      ? l10n.t('chat.unpin')
                                      : l10n.t('chat.pin'),
                                  icon: Icon(
                                    _post!.isPinned
                                        ? Icons.push_pin
                                        : Icons.push_pin_outlined,
                                    color: _post!.isPinned
                                        ? theme.colorScheme.primary
                                        : null,
                                  ),
                                  onPressed: _postMutationPending
                                      ? null
                                      : _togglePin,
                                ),
                              ],
                            ),
                            const SizedBox(height: 14),
                            if (_post!.markdown case final source?)
                              PostMarkdownBody(source: source)
                            else
                              Text(
                                _post!.content,
                                style: theme.textTheme.bodyLarge,
                              ),
                            ContentLinkPreview(
                              content: _post!.content,
                              markdown: _post!.markdown,
                            ),
                            if (_post!.poll case final poll?)
                              PostPollCard(
                                key: ValueKey((
                                  _post!.groupId,
                                  _post!.postId,
                                  poll.pollId,
                                )),
                                groupId: _post!.groupId,
                                postId: _post!.postId,
                                poll: poll,
                                canWrite: _group?.canWritePosts ?? false,
                              ),
                            const SizedBox(height: 14),
                            _GroupPostActions(
                              post: _post!,
                              pending: _postMutationPending,
                              onLike: _toggleLike,
                              onBookmark: _toggleBookmark,
                            ),
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 16),
                              child: Divider(
                                height: 1,
                                color: theme.dividerColor,
                              ),
                            ),
                            ..._buildComments(l10n),
                          ],
                        ),
                      ),
                    ),
                    if (_canComment) _buildCommentComposer(l10n, theme),
                  ],
                ),
              ),
            ),
    );
  }
}
