import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/pill_tag.dart';
import '../../../shared/widgets/ui/subtle_grid_box.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../posts/data/local_post_drafts.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../notifications/data/unread_summary.dart';
import '../../notifications/presentation/unread_summary_controller.dart';
import '../../posts/domain/post_draft.dart';
import '../../posts/domain/post_markdown.dart';
import '../../posts/domain/post_poll.dart';
import '../../posts/presentation/post_draft_actions.dart';
import '../../posts/presentation/post_draft_scope.dart';
import '../../posts/presentation/post_drafts_screen.dart';
import '../../posts/presentation/post_markdown_body.dart';
import '../../posts/presentation/post_markdown_field.dart';
import '../../posts/presentation/post_poll_card.dart';
import '../../posts/presentation/post_poll_composer.dart';
import '../domain/group_models.dart';
import 'group_image_upload.dart';

part 'group_detail_controller.dart';
part 'group_post_composer.dart';
part 'group_detail_header.dart';
part 'group_post_tile.dart';

class GroupDetailScreen extends ConsumerStatefulWidget {
  const GroupDetailScreen({super.key, required this.slug}) : resumeDraft = null;
  const GroupDetailScreen.resumeDraft({super.key, required this.resumeDraft})
    : slug = '';

  final String slug;
  final ScopedPostDraft? resumeDraft;

  @override
  ConsumerState<GroupDetailScreen> createState() => _GroupDetailScreenState();
}

class _GroupDetailScreenState extends _GroupDetailController
    with _GroupPostComposer {
  @override
  Widget build(BuildContext context) {
    ref.listen(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    if (widget.resumeDraft != null) {
      return Scaffold(
        appBar: AppBar(
          leading: const SafeBackButton(fallbackRoute: '/groups'),
          title: Text(l10n.t('draft.title')),
        ),
        body: _expired
            ? EmptyView(message: l10n.t('visibility.sessionChanged'))
            : null,
      );
    }
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final dockInset = MediaQuery.sizeOf(context).width < AppBreakpoints.medium
        ? 80.0
        : 0.0;
    return Scaffold(
      backgroundColor: social.surfaceBase,
      appBar: AppBar(
        leading: const SafeBackButton(fallbackRoute: '/groups'),
        backgroundColor: social.glassSurface,
        elevation: 0,
        scrolledUnderElevation: 0,
        title: Text(
          _group?.name ?? l10n.t('group.group'),
          style: theme.textTheme.titleLarge?.copyWith(
            fontSize: 18,
            fontWeight: FontWeight.w600,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        actions: [
          if (!_expired && _group != null && !_loading)
            IconButton(
              icon: const Icon(Icons.cloud_outlined),
              tooltip: l10n.t('draft.title'),
              onPressed: _composing ? null : _openCloudDrafts,
            ),
          // Manage is owner/admin/moderator only — not every member.
          if (!_loading &&
              _group != null &&
              _activeMember(_group!) &&
              _canManageGroup(_group!.membership.role))
            IconButton(
              icon: const Icon(Icons.settings_outlined),
              tooltip: l10n.t('common.settings'),
              onPressed: () => context.push('/groups/${widget.slug}/manage'),
            ),
        ],
      ),
      floatingActionButton:
          !_loading && !_busy && _group != null && _group!.canWritePosts
          ? Padding(
              padding: EdgeInsets.only(bottom: dockInset),
              child: FloatingActionButton.extended(
                shape: const StadiumBorder(),
                elevation: theme.brightness == Brightness.dark ? 0 : 2,
                onPressed: _composing ? null : _composePost,
                icon: const Icon(Icons.edit),
                label: Text(
                  l10n.t('group.new_post'),
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
              ),
            )
          : null,
      body: _expired
          ? EmptyView(message: l10n.t('visibility.sessionChanged'))
          : _loading
          ? const LoadingView()
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : _group == null
          ? const SizedBox.shrink()
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: RefreshIndicator(
                  onRefresh: _load,
                  child: NotificationListener<ScrollNotification>(
                    onNotification: (n) {
                      if (n.metrics.pixels >= n.metrics.maxScrollExtent - 200) {
                        _loadMorePosts();
                      }
                      return false;
                    },
                    child: ListView(
                      padding: const EdgeInsets.fromLTRB(16, 12, 16, 108),
                      children: [
                        _GroupDetailHeader(
                          group: _group!,
                          busy: _busy,
                          onToggleMembership: _toggleMembership,
                        ),
                        const SizedBox(height: 12),
                        if (_posts.isEmpty)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 12),
                            child: EmptyView(
                              message: l10n.t(
                                _group!.privacy != 'public' &&
                                        !_activeMember(_group!)
                                    ? 'group.member_posts_only'
                                    : 'group.no_posts',
                              ),
                            ),
                          )
                        else
                          for (final p in _posts)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 10),
                              child: _GroupPostTile(
                                post: p,
                                canWrite: _group!.canWritePosts,
                                onTap: () => context.push(
                                  '/groups/${widget.slug}/posts/${p.postId}',
                                ),
                              ),
                            ),
                        if (_hasNext)
                          const Padding(
                            padding: EdgeInsets.all(24),
                            child: Center(child: CircularProgressIndicator()),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
    );
  }
}

bool _canManageGroup(String? role) {
  return role == 'owner' || role == 'admin' || role == 'moderator';
}

bool _activeMember(V2Group group) => group.membership.status == 'active';

bool _canChangeMembership(V2Group group) {
  final status = group.membership.status;
  if (status == 'pending') return true;
  if (status == 'active' || status == 'muted') {
    return group.membership.role != 'owner';
  }
  return !group.membership.isMember &&
      status == null &&
      group.privacy != 'secret';
}
