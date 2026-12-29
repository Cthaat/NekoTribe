import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/motion/entrance.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/media_lightbox.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/subtle_grid_box.dart';
import '../../b31/presentation/b31_lists_sheet.dart';
import '../../posts/domain/post_models.dart';
import '../../posts/presentation/post_card.dart';
import '../../posts/presentation/report_dialog.dart';
import '../../auth/data/auth_repository.dart';
import '../domain/user_models.dart';
import 'profile_pinned_post.dart';

part 'profile_controller.dart';
part 'profile_header.dart';
part 'profile_follow_button.dart';
part 'profile_tabs.dart';

enum _VisibilityAction { block, mute, muteDay }

class ProfileScreen extends ConsumerStatefulWidget {
  const ProfileScreen({super.key, required this.userId});
  final int userId;

  @override
  ConsumerState<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends _ProfileController {
  @override
  Widget build(BuildContext context) {
    final signedIn = ref.watch(authSessionProvider).isAuthenticated;
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) {
        _observe(auth);
        _resetProfile();
      }
    });
    ref.listen(usersRepositoryProvider, (_, repository) => _resetProfile());
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final menuScope = _scope;
    final pinProvider = profilePinnedPostProvider(widget.userId);
    final showPin =
        signedIn &&
        !_restricted &&
        !_changing &&
        _user?.userId == widget.userId;
    final pin = showPin ? ref.watch(pinProvider) : null;
    final pinController = showPin ? ref.read(pinProvider.notifier) : null;
    final visiblePosts = profilePostsWithPin(_posts, pin?.post);
    final canPin =
        _user?.relationship.isSelf == true &&
        pin?.ready == true &&
        pin?.busy == false;

    final showProfileBack =
        Navigator.of(context).canPop() ||
        GoRouter.maybeOf(
              context,
            )?.routerDelegate.currentConfiguration.uri.path !=
            '/me';

    if (_loading) {
      return Scaffold(
        backgroundColor: social.surfaceBase,
        extendBodyBehindAppBar: true,
        appBar: LiquidGlassAppBar(
          automaticallyImplyLeading: showProfileBack,
          leading: showProfileBack
              ? const SafeBackButton(fallbackRoute: '/feed')
              : null,
          title: Text(l10n.t('settings.account.profile')),
        ),
        body: SkeletonCrossFade(
          loading: true,
          child: const LoadingView(
            layout: SkeletonLayout.profile,
            top: kToolbarHeight,
          ),
        ),
      );
    }
    if (_error != null) {
      return Scaffold(
        backgroundColor: social.surfaceBase,
        extendBodyBehindAppBar: true,
        appBar: LiquidGlassAppBar(
          automaticallyImplyLeading: showProfileBack,
          leading: showProfileBack
              ? const SafeBackButton(fallbackRoute: '/feed')
              : null,
          title: Text(l10n.t('settings.account.profile')),
        ),
        body: SkeletonCrossFade(
          loading: false,
          child: ErrorView(error: _error!, onRetry: _load),
        ),
      );
    }
    final user = _user;
    if (user == null) {
      return Scaffold(
        backgroundColor: social.surfaceBase,
        extendBodyBehindAppBar: true,
        appBar: LiquidGlassAppBar(
          automaticallyImplyLeading: showProfileBack,
          leading: showProfileBack
              ? const SafeBackButton(fallbackRoute: '/feed')
              : null,
          title: Text(l10n.t('settings.account.profile')),
        ),
        body: SkeletonCrossFade(
          loading: false,
          child: EmptyView(message: l10n.t('feed.empty')),
        ),
      );
    }

    final displayName = user.displayName.trim().isEmpty
        ? user.username
        : user.displayName;
    return Scaffold(
      extendBodyBehindAppBar: true,
      backgroundColor: social.surfaceBase,
      body: SkeletonCrossFade(
        loading: false,
        child: Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: const BoxConstraints(
              maxWidth: AppBreakpoints.contentMaxWidth,
            ),
            child: _ProfilePages(
              controller: _tabs,
              headerScroll: _headerScroll,
              onLoadMore: _loadMore,
              toolbar: AppBar(
                toolbarHeight: kToolbarHeight,
                elevation: 0,
                scrolledUnderElevation: 0,
                backgroundColor: Colors.transparent,
                surfaceTintColor: Colors.transparent,
                forceMaterialTransparency: true,
                automaticallyImplyLeading: showProfileBack,
                flexibleSpace: const ScrollingGlassHeader(),
                leading: showProfileBack
                    ? const SafeBackButton(fallbackRoute: '/feed')
                    : null,
                title: AnimatedSwitcher(
                  duration: AppMotion.resolve(context, AppMotion.fast),
                  child: _showAppBarTitle
                      ? Column(
                          key: const ValueKey('collapsed-profile-title'),
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              displayName,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.titleMedium?.copyWith(
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            Text(
                              l10n
                                  .t('profile.posts_subtitle')
                                  .replaceFirst(
                                    '{count}',
                                    '${user.postsCount}',
                                  ),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.labelSmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ],
                        )
                      : const SizedBox.shrink(
                          key: ValueKey('empty-profile-title'),
                        ),
                ),
                actions: [
                  if (signedIn &&
                      !_changing &&
                      !_restricted &&
                      user.userId == widget.userId &&
                      !user.relationship.isSelf &&
                      ref.watch(b31ClientEnabledProvider))
                    IconButton(
                      key: const Key('profile-b31-lists'),
                      tooltip: l10n.t('b31.lists.title'),
                      icon: const Icon(Icons.playlist_add),
                      onPressed: _relationshipBusy
                          ? null
                          : () {
                              if (_isCurrent(menuScope)) {
                                showB31ListsSheet(
                                  context: context,
                                  candidate: user,
                                );
                              }
                            },
                    ),
                  if (signedIn &&
                      !_changing &&
                      user.userId == widget.userId &&
                      !user.relationship.isSelf)
                    PopupMenuButton<_VisibilityAction>(
                      tooltip: l10n.t('visibility.actions'),
                      enabled: !_relationshipBusy,
                      onSelected: (action) {
                        if (_isCurrent(menuScope)) _changeVisibility(action);
                      },
                      itemBuilder: (context) => [
                        PopupMenuItem(
                          value: _VisibilityAction.muteDay,
                          child: Text(l10n.t('visibility.muteDay')),
                        ),
                        PopupMenuItem(
                          value: _VisibilityAction.mute,
                          child: Text(l10n.t('visibility.mute')),
                        ),
                        if (!_locallyBlocked && !user.relationship.isBlocking)
                          PopupMenuItem(
                            value: _VisibilityAction.block,
                            child: Text(l10n.t('visibility.block')),
                          ),
                      ],
                    ),
                ],
              ),
              summary: SliverToBoxAdapter(
                child: _ProfileHeader(
                  user: user,
                  onFollow: _relationshipBusy ? null : _toggleFollow,
                  onMessage: _relationshipBusy ? null : _openDirectMessage,
                  onEditProfile: () => context.push('/account/profile'),
                  restricted: _restricted,
                  mutualFollowing: _mutualFollowing,
                  mutualFollowingTotal: _mutualFollowingTotal,
                ),
              ),
              tabHeader: SliverPersistentHeader(
                pinned: true,
                delegate: _ProfileTabsDelegate(
                  controller: _tabs,
                  labels: [
                    l10n.t('profile.tab.posts'),
                    l10n.t('profile.tab.replies'),
                    l10n.t('profile.tab.media'),
                  ],
                ),
              ),
              pageSlivers: (index) {
                final displayedPosts = switch (index) {
                  1 =>
                    visiblePosts
                        .where((post) => post.replyToPostId != null)
                        .toList(),
                  2 =>
                    visiblePosts
                        .where((post) => post.media.isNotEmpty)
                        .toList(),
                  _ => visiblePosts,
                };
                return [
                  if (_loadingPosts)
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
                        child: Column(
                          children: [
                            for (var i = 0; i < 4; i++)
                              const Padding(
                                padding: EdgeInsets.only(bottom: 12),
                                child: PostSkeleton(),
                              ),
                          ],
                        ),
                      ),
                    )
                  else if (_postsError != null && displayedPosts.isEmpty)
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: ErrorView(
                          error: _postsError!,
                          onRetry: _loadPosts,
                        ),
                      ),
                    )
                  else if (displayedPosts.isEmpty)
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.all(32),
                        child: EmptyView(message: l10n.t('feed.empty')),
                      ),
                    )
                  else ...[
                    SliverList(
                      delegate: SliverChildBuilderDelegate(
                        (context, index) {
                          final post = displayedPosts[index];
                          return Padding(
                            key: ValueKey(post.postId),
                            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                            child: PostCard(
                              post: post,
                              avatarHeroTag:
                                  'profile-${widget.userId}-$index-avatar-${post.postId}-${post.author.userId}',
                              profilePinned: pin?.post?.postId == post.postId,
                              onChangeProfilePin:
                                  canPin &&
                                      post.author.userId == widget.userId &&
                                      pinController != null
                                  ? (pinned) {
                                      if (_isCurrent(menuScope)) {
                                        changeProfilePin(
                                          context,
                                          pinController,
                                          post,
                                          pinned: pinned,
                                        );
                                      }
                                    }
                                  : null,
                              onChanged: (updated) {
                                if (!_isCurrent(menuScope)) return;
                                pinController?.update(updated);
                                final idx = _posts.indexWhere(
                                  (item) => item.postId == updated.postId,
                                );
                                if (idx >= 0) {
                                  setState(() => _posts[idx] = updated);
                                }
                              },
                              onDeleted: () {
                                if (!_isCurrent(menuScope)) return;
                                pinController?.remove(post.postId);
                                setState(() {
                                  _posts = _posts
                                      .where(
                                        (item) => item.postId != post.postId,
                                      )
                                      .toList();
                                });
                              },
                              onReport: () => showReportDialog(
                                context,
                                ref,
                                targetType: 'post',
                                targetId: post.postId,
                              ),
                            ),
                          );
                        },
                        childCount: displayedPosts.length,
                        findChildIndexCallback: (key) {
                          if (key is! ValueKey<int>) return null;
                          final idx = displayedPosts.indexWhere(
                            (post) => post.postId == key.value,
                          );
                          return idx < 0 ? null : idx;
                        },
                      ),
                    ),
                    if (index == 0 && (_hasNext || _postsError != null))
                      SliverToBoxAdapter(
                        child: _postsError != null
                            ? ErrorView(
                                error: _postsError!,
                                onRetry: _loadPosts,
                              )
                            : const Padding(
                                padding: EdgeInsets.all(24),
                                child: Center(
                                  child: CircularProgressIndicator(),
                                ),
                              ),
                      ),
                  ],
                  const SliverToBoxAdapter(child: SizedBox(height: 96)),
                ];
              },
            ),
          ),
        ),
      ),
    );
  }
}
