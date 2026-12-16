// 用户公开主页页面及头部信息卡片、粘性标签页、关注按钮与头像灯箱等子组件。
// 核心流程：加载目标用户资料后串行拉取帖子分页，并与 `profilePinnedPostProvider` 合并展示置顶帖；
// 同时支持关注/取关、拉黑/静音、发起私信，并通过 `_scope` 与会话版本校验防止切人或切号时的异步串态。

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
import '../../posts/domain/post_models.dart';
import '../../posts/presentation/post_card.dart';
import '../../posts/presentation/report_dialog.dart';
import '../../auth/data/auth_repository.dart';
import '../domain/user_models.dart';
import 'profile_pinned_post.dart';

/// 右上角菜单支持的可见性管控动作：永久拉黑、永久静音、静音 24 小时。
enum _VisibilityAction { block, mute, muteDay }

/// 用户个人主页页面，根据传入的 `userId` 展示资料卡、帖子/回复/媒体三个分区及关系操作。
class ProfileScreen extends ConsumerStatefulWidget {
  const ProfileScreen({super.key, required this.userId});
  final int userId;

  @override
  ConsumerState<ProfileScreen> createState() => _ProfileScreenState();
}

/// `ProfileScreen` 状态机，管理资料加载、帖子分页、关系操作互斥及会话切换隔离。
class _ProfileScreenState extends ConsumerState<ProfileScreen> with SingleTickerProviderStateMixin {
  V2PublicUser? _user;
  List<V2Post> _posts = [];
  bool _loading = true;
  bool _loadingPosts = false;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;
  Object? _postsError;
  // 作用域版本号，每次切换用户或重置会话时递增，用于丢弃过期的异步响应
  int _scope = 0;
  // 防止关注、拉黑、静音、私信等关系类操作并发重入
  bool _relationshipBusy = false;
  // 拉黑成功后在重新拉取完成前立即生效的本地拦截标记
  bool _locallyBlocked = false;
  late final _tabs = TabController(length: 3, vsync: this);
  final _headerScroll = ScrollController();

  /// 监听外层滚动偏移，头部名片滚出视口（> 130px）后在顶部栏切出折叠标题。
  void _updateTitle() {
    final collapsed = _headerScroll.offset > 130;
    if (collapsed != _showAppBarTitle) setState(() => _showAppBarTitle = collapsed);
  }
  bool _showAppBarTitle = false;
  late AuthRepository _auth;
  late int _revision;
  late bool _changing;
  VoidCallback? _stopObserving;

  @override
  void initState() {
    super.initState();
    _headerScroll.addListener(_updateTitle);
    _observe(ref.read(authRepositoryProvider));
    _load();
  }

  /// 订阅指定 `AuthRepository` 的会话变更，一旦版本或切换态发生变化即清空并重载主页。
  void _observe(AuthRepository auth) {
    _stopObserving?.call();
    _auth = auth;
    _revision = auth.sessionRevision;
    _changing = auth.isSessionChanging;
    _stopObserving = auth.listenSessionChanges(() {
      if (!mounted || !identical(auth, _auth)) return;
      if (_revision == auth.sessionRevision &&
          _changing == auth.isSessionChanging) {
        return;
      }
      _revision = auth.sessionRevision;
      _changing = auth.isSessionChanging;
      _resetProfile();
    });
  }

  /// 递增 `_scope` 并清空当前资料与帖子缓存；若会话不在切换中则立即重新加载。
  void _resetProfile() {
    setState(() {
      _scope++;
      _relationshipBusy = false;
      _locallyBlocked = false;
      _user = null;
      _posts = [];
      _error = null;
      _postsError = null;
      _loadingPosts = false;
      _loading = true;
    });
    // 会话切换完成前保持骨架屏，避免以中间态凭证发起请求
    if (!_changing) _load();
  }

  /// 校验异步回调对应的 `scope` 是否仍匹配当前页面、仓库实例及稳定会话版本。
  bool _isCurrent(int scope) =>
      mounted &&
      scope == _scope &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      _auth.sessionRevision == _revision &&
      !_auth.isSessionChanging;

  /// 判断目标用户是否处于拉黑/被拉黑受限关系（受限时隐藏关注、私信与置顶帖）。
  bool get _restricted =>
      _locallyBlocked ||
      (_user?.relationship.isBlocking ?? false) ||
      (_user?.relationship.isBlocked ?? false);

  /// 路由参数 `userId` 变化时重置整个主页状态，防止旧用户数据残留。
  @override
  void didUpdateWidget(covariant ProfileScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.userId != widget.userId) _resetProfile();
  }

  @override
  void dispose() {
    _stopObserving?.call();
    _tabs.dispose();
    _headerScroll.dispose();
    super.dispose();
  }

  /// 拉取用户公开资料；成功后紧接着加载第一页帖子列表。
  Future<void> _load() async {
    final scope = _scope;
    final target = widget.userId;
    if (!_isCurrent(scope)) return;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final user = await ref.read(usersRepositoryProvider).getUserById(target);
      if (!_isCurrent(scope)) return;
      setState(() {
        _user = user;
        _loading = false;
      });
      await _loadPosts();
    } catch (e) {
      if (!_isCurrent(scope)) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 加载目标用户的第一页帖子，错误单独保存在 `_postsError` 中，不影响已渲染的头部资料卡。
  Future<void> _loadPosts() async {
    final scope = _scope;
    final target = widget.userId;
    if (!_isCurrent(scope) || _loadingPosts || _user?.userId != target) return;
    setState(() {
      _loadingPosts = true;
      _postsError = null;
    });
    try {
      final posts = await ref
          .read(postsApiProvider)
          .getUserPostsById(target, page: 1, size: 20);
      if (!_isCurrent(scope)) return;
      setState(() {
        _posts = posts.items;
        _page = 1;
        _hasNext = posts.hasNext;
      });
    } catch (e) {
      if (!_isCurrent(scope)) return;
      setState(() => _postsError = e);
    } finally {
      if (_isCurrent(scope)) setState(() => _loadingPosts = false);
    }
  }

  /// 触底加载下一页帖子，通过 `appendProfilePosts` 按 `postId` 去重追加。
  Future<void> _loadMore() async {
    if (_loadingMore || !_hasNext || _loading || _loadingPosts) return;
    final scope = _scope;
    if (!_isCurrent(scope)) return;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(postsApiProvider)
          .getUserPostsById(widget.userId, page: next, size: 20);
      if (!_isCurrent(scope)) return;
      setState(() {
        _posts = appendProfilePosts(_posts, page.items);
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!_isCurrent(scope)) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 切换对目标用户的关注状态，并根据服务端返回的最新关系精确增量修正粉丝数。
  Future<void> _toggleFollow() async {
    final user = _user;
    final scope = _scope;
    if (user == null ||
        user.userId != widget.userId ||
        _restricted ||
        _relationshipBusy ||
        !_isCurrent(scope)) {
      return;
    }
    // 未登录用户先引导登录
    if (!requireAuthenticatedAction(context, ref)) return;
    final wasFollowing = user.relationship.isFollowing;
    setState(() => _relationshipBusy = true);
    try {
      final repo = ref.read(usersRepositoryProvider);
      final rel = wasFollowing
          ? await repo.unfollow(user.userId)
          : await repo.follow(user.userId);
      if (!_isCurrent(scope)) return;
      setState(() {
        // 仅在关注状态实际发生翻转时增减 `followersCount`，避免重复请求导致计数漂移
        _user = V2PublicUser(
          userId: _user!.userId,
          username: _user!.username,
          displayName: _user!.displayName,
          avatarUrl: _user!.avatarUrl,
          bio: _user!.bio,
          location: _user!.location,
          website: _user!.website,
          isVerified: _user!.isVerified,
          followersCount:
              _user!.followersCount +
              (rel.isFollowing && !wasFollowing
                  ? 1
                  : !rel.isFollowing && wasFollowing
                  ? -1
                  : 0),
          followingCount: _user!.followingCount,
          postsCount: _user!.postsCount,
          likesCount: _user!.likesCount,
          relationship: rel,
          onlineStatus: _user!.onlineStatus,
          lastSeenAt: _user!.lastSeenAt,
        );
      });
    } catch (e) {
      if (!_isCurrent(scope)) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_isCurrent(scope)) setState(() => _relationshipBusy = false);
    }
  }

  /// 执行拉黑、永久静音或 24 小时静音操作。
  /// 拉黑需二次弹窗确认，成功后立即置位 `_locallyBlocked`、失效置顶帖缓存并重载主页。
  Future<void> _changeVisibility(_VisibilityAction action) async {
    final user = _user;
    final scope = _scope;
    if (user == null ||
        user.userId != widget.userId ||
        user.relationship.isSelf ||
        _relationshipBusy ||
        !_isCurrent(scope)) {
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    final repository = ref.read(usersRepositoryProvider);
    final l10n = AppLocalizations.of(context);
    setState(() => _relationshipBusy = true);
    try {
      if (action == _VisibilityAction.block) {
        final name = user.displayName.isEmpty
            ? user.username
            : user.displayName;
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (dialog) => AlertDialog(
            title: Text(l10n.t('visibility.block')),
            content: Text(
              l10n.t('visibility.confirmBlock').replaceFirst('{name}', name),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialog, false),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(dialog, true),
                child: Text(l10n.t('visibility.block')),
              ),
            ],
          ),
        );
        // 弹窗期间可能发生切号或仓库替换，继续前需重新校验上下文有效性
        if (confirmed != true ||
            !_isCurrent(scope) ||
            !identical(ref.read(usersRepositoryProvider), repository)) {
          return;
        }
        await repository.blockUser(user.userId);
        if (!_isCurrent(scope)) return;
        setState(() => _locallyBlocked = true);
        ref.invalidate(profilePinnedPostProvider(user.userId));
        await _load();
      } else {
        // 静音 24 小时按 UTC 绝对过期时间提交，永久静音传 `null`
        final expiry = action == _VisibilityAction.muteDay
            ? DateTime.now().toUtc().add(const Duration(hours: 24))
            : null;
        await repository.muteUser(user.userId, expiresAt: expiry);
      }
      if (_isCurrent(scope)) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(l10n.t('visibility.saved'))));
      }
    } catch (error) {
      if (_isCurrent(scope)) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (_isCurrent(scope)) setState(() => _relationshipBusy = false);
    }
  }

  /// 创建或打开与目标用户的私信会话，并携带展示名跳转到聊天详情页。
  Future<void> _openDirectMessage() async {
    final user = _user;
    final scope = _scope;
    if (user == null ||
        user.userId != widget.userId ||
        _restricted ||
        _relationshipBusy ||
        !_isCurrent(scope)) {
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    try {
      final conversation = await ref
          .read(chatApiProvider)
          .openConversation(userId: user.userId);
      if (!_isCurrent(scope) || _restricted) return;
      final displayName = user.displayName.trim().isNotEmpty
          ? user.displayName
          : user.username;
      context.push(
        '/chat/conversation/${conversation.conversationId}',
        extra: {'title': displayName, 'name': displayName},
      );
    } catch (e) {
      if (!_isCurrent(scope)) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    final signedIn = ref.watch(authSessionProvider).isAuthenticated;
    // 监听仓库实例切换（例如后端端点变更），及时重新订阅并重置页面状态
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
    // 仅在已登录、非受限关系且用户资料已就绪时订阅置顶帖，避免未授权或拉黑态触发额外请求
    final showPin =
        signedIn &&
        !_restricted &&
        !_changing &&
        _user?.userId == widget.userId;
    final pin = showPin ? ref.watch(pinProvider) : null;
    final pinController = showPin ? ref.read(pinProvider.notifier) : null;
    final visiblePosts = profilePostsWithPin(_posts, pin?.post);
    // 仅主页本人且置顶控制器空闲就绪时开放置顶/取消置顶操作
    final canPin =
        _user?.relationship.isSelf == true &&
        pin?.ready == true &&
        pin?.busy == false;

    // 底部主 Tab `/me` 且无路由栈可回退时隐藏返回按钮，访问他人主页时始终显示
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
        body: SkeletonCrossFade(loading: true, child: const LoadingView(layout: SkeletonLayout.profile, top: kToolbarHeight)),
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
        body: SkeletonCrossFade(loading: false, child: ErrorView(error: _error!, onRetry: _load)),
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
        body: SkeletonCrossFade(loading: false, child: EmptyView(message: l10n.t('feed.empty'))),
      );
    }

    final displayName = user.displayName.trim().isEmpty
        ? user.username
        : user.displayName;
    return Scaffold(
      extendBodyBehindAppBar: true,
      backgroundColor: social.surfaceBase,
      body: SkeletonCrossFade(loading: false, child: Align(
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
              // 按标签页客户端过滤已加载的帖子流：0=全部帖子，1=仅回复，2=含媒体附件
              final displayedPosts = switch (index) {
                1 => visiblePosts.where((post) => post.replyToPostId != null).toList(),
                2 => visiblePosts.where((post) => post.media.isNotEmpty).toList(),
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
                              // 帖子局部更新时同步刷新置顶帖缓存与列表项，保持点赞/收藏等计数一致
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
                              // 删帖时同时通知置顶控制器记录删除并从本地时间线移除
                              if (!_isCurrent(menuScope)) return;
                              pinController?.remove(post.postId);
                              setState(() {
                                _posts = _posts
                                    .where((item) => item.postId != post.postId)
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
                          ? ErrorView(error: _postsError!, onRetry: _loadPosts)
                          : const Padding(
                              padding: EdgeInsets.all(24),
                              child: Center(child: CircularProgressIndicator()),
                            ),
                    ),
                ],
                const SliverToBoxAdapter(child: SizedBox(height: 96)),
              ];
            },
          ),
        ),
      )),
    );
  }
}

/// 用户主页顶部资料卡片：包含网格背景、头像与在线状态角标、关系操作按钮及统计数据。
class _ProfileHeader extends StatelessWidget {
  const _ProfileHeader({
    required this.user,
    required this.onFollow,
    required this.onMessage,
    required this.onEditProfile,
    required this.restricted,
  });

  final V2PublicUser user;
  final VoidCallback? onFollow;
  final VoidCallback? onMessage;
  final VoidCallback onEditProfile;
  final bool restricted;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final l10n = AppLocalizations.of(context);
    final displayName = user.displayName.trim().isEmpty
        ? user.username
        : user.displayName;

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
      child: Container(
        decoration: BoxDecoration(
          color: social.surfaceCard,
          borderRadius: BorderRadius.circular(AppRadius.card),
          boxShadow: isDark
              ? const <BoxShadow>[]
              : const <BoxShadow>[
                  BoxShadow(
                    color: Color(0x080F172A),
                    blurRadius: 8,
                    offset: Offset(0, 2),
                  ),
                ],
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Stack(
              clipBehavior: Clip.none,
              children: [
                SubtleGridBox(
                  backgroundColor: scheme.surfaceContainer,
                  child: const SizedBox(height: 116, width: double.infinity),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 76, 16, 0),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      TweenAnimationBuilder<double>(
                        tween: Tween(begin: 0.94, end: 1.0),
                        duration: AppMotion.resolve(context, AppMotion.glide),
                        curve: AppMotion.glideCurve,
                        builder: (context, scale, child) =>
                            Transform.scale(scale: scale, child: child),
                        child: Stack(
                          clipBehavior: Clip.none,
                          children: [
                            Container(
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: social.surfaceCard,
                                border: Border.all(
                                  color: social.surfaceCard,
                                  width: 4,
                                ),
                              ),
                              child: _ProfileAvatar(url: user.avatarUrl, id: user.userId, name: displayName),
                            ),
                            if (user.onlineStatus == 'online')
                              Positioned(
                                right: 4,
                                bottom: 4,
                                child: Tooltip(
                                  message: l10n.t('profile.online'),
                                  child: Container(
                                    width: 15,
                                    height: 15,
                                    decoration: BoxDecoration(
                                      color: social.statusOnlineFg,
                                      shape: BoxShape.circle,
                                      border: Border.all(
                                        color: social.surfaceCard,
                                        width: 2.5,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                      Padding(
                        padding: const EdgeInsets.only(bottom: 4),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (user.relationship.isSelf)
                              FilledButton.tonal(
                                onPressed: onEditProfile,
                                style: FilledButton.styleFrom(
                                  backgroundColor: scheme.surfaceContainer,
                                  foregroundColor: scheme.onSurface,
                                  elevation: 0,
                                  shape: const StadiumBorder(),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 16,
                                    vertical: 10,
                                  ),
                                ),
                                child: Text(
                                  l10n.t('profile.edit_profile'),
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              )
                            else if (!restricted) ...[
                              IconButton.filledTonal(
                                tooltip: l10n.t('profile.message'),
                                onPressed: onMessage,
                                style: IconButton.styleFrom(
                                  backgroundColor: scheme.surfaceContainer,
                                  foregroundColor: scheme.onSurface,
                                  fixedSize: const Size(38, 38),
                                ),
                                icon: const Icon(Icons.mail_outline, size: 18),
                              ),
                              const SizedBox(width: 8),
                              _FollowButton(
                                isFollowing: user.relationship.isFollowing,
                                followLabel: l10n.t('common.follow'),
                                followingLabel: l10n.t('right_rail.following'),
                                unfollowLabel: l10n.t('common.unfollow'),
                                onTap: onFollow,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Flexible(
                        child: Text(
                          displayName,
                          style: theme.textTheme.titleLarge?.copyWith(
                            fontSize: 18,
                            fontWeight: FontWeight.w600,
                            letterSpacing: -0.2,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (user.verified) ...[
                        const SizedBox(width: 4),
                        Icon(Icons.verified, size: 18, color: scheme.primary),
                      ],
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '@${user.username}',
                    style: theme.textTheme.bodyMedium?.copyWith(
                      fontSize: 13.5,
                      color: social.inkTertiary,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (user.bio.trim().isNotEmpty) ...[
                    const SizedBox(height: 10),
                    Text(
                      user.bio,
                      style: theme.textTheme.bodyMedium?.copyWith(height: 1.55),
                    ),
                  ],
                  if (user.location.isNotEmpty || user.website.isNotEmpty) ...[
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 14,
                      runSpacing: 6,
                      children: [
                        if (user.location.isNotEmpty)
                          _MetaItem(
                            icon: Icons.place_outlined,
                            text: user.location,
                          ),
                        if (user.website.isNotEmpty)
                          _MetaItem(icon: Icons.link, text: user.website),
                      ],
                    ),
                  ],
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 18,
                    runSpacing: 6,
                    children: [
                      _ProfileStat(
                        label: l10n.t('profile.following'),
                        value: user.followingCount,
                      ),
                      _ProfileStat(
                        label: l10n.t('profile.followers'),
                        value: user.followersCount,
                      ),
                      _ProfileStat(
                        label: l10n.t('profile.posts'),
                        value: user.postsCount,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 关注/已关注切换按钮。
/// 桌面端悬停在“已关注”状态时切换为警戒色“取消关注”，移动端点击触发轻微触觉反馈。
class _FollowButton extends StatefulWidget {
  const _FollowButton({
    required this.isFollowing,
    required this.followLabel,
    required this.followingLabel,
    required this.unfollowLabel,
    required this.onTap,
  });

  final bool isFollowing;
  final String followLabel;
  final String followingLabel;
  final String unfollowLabel;
  final VoidCallback? onTap;

  @override
  State<_FollowButton> createState() => _FollowButtonState();
}

class _FollowButtonState extends State<_FollowButton> {
  bool _hovered = false;

  /// 在 iOS/Android 端提供轻触反馈后再转发点击事件。
  void _handleTap() {
    if (!kIsWeb &&
        (defaultTargetPlatform == TargetPlatform.iOS ||
            defaultTargetPlatform == TargetPlatform.android)) {
      HapticFeedback.lightImpact();
    }
    widget.onTap?.call();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final showUnfollow = widget.isFollowing && _hovered;

    return MouseRegion(
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: SpringPop(value: widget.isFollowing, from: .94, child: AnimatedSize(
        duration: AppMotion.resolve(context, AppMotion.glide),
        curve: AppMotion.glideCurve,
        child: widget.isFollowing
            ? FilledButton.tonal(
                onPressed: widget.onTap == null ? null : _handleTap,
                style: FilledButton.styleFrom(
                  shape: const StadiumBorder(),
                  elevation: 0,
                  foregroundColor: showUnfollow
                      ? scheme.error
                      : scheme.onSurface,
                  backgroundColor: showUnfollow
                      ? scheme.error.withValues(alpha: 0.10)
                      : scheme.surfaceContainer,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 18,
                    vertical: 10,
                  ),
                ),
                child: Text(
                  showUnfollow ? widget.unfollowLabel : widget.followingLabel,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
              )
            : FilledButton(
                onPressed: widget.onTap == null ? null : _handleTap,
                style: FilledButton.styleFrom(
                  shape: const StadiumBorder(),
                  elevation: 0,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 20,
                    vertical: 10,
                  ),
                ),
                child: Text(
                  widget.followLabel,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
              ),
      )),
    );
  }
}

/// 个人主页嵌套滚动布局容器：组合顶部栏、资料头部、吸顶标签栏及多页 `TabBarView`。
/// 通过 `SliverOverlapAbsorber` 与 `SliverOverlapInjector` 避免吸顶标签遮挡子列表顶部内容。
class _ProfilePages extends StatelessWidget {
  const _ProfilePages({required this.controller, required this.headerScroll,
    required this.onLoadMore, required this.toolbar, required this.summary, required this.tabHeader,
    required this.pageSlivers});

  final TabController controller;
  final ScrollController headerScroll;
  final VoidCallback onLoadMore;
  final PreferredSizeWidget toolbar;
  final Widget summary, tabHeader;
  final List<Widget> Function(int) pageSlivers;

  @override
  Widget build(BuildContext context) => Column(children: [
    SizedBox(height: toolbar.preferredSize.height + MediaQuery.paddingOf(context).top, child: toolbar),
    Expanded(child: NestedScrollView(
    controller: headerScroll,
    headerSliverBuilder: (context, _) => [
      summary,
      // 吸收吸顶标签栏高度，由各分页内的 `SliverOverlapInjector` 精确补偿
      SliverOverlapAbsorber(
        handle: NestedScrollView.sliverOverlapAbsorberHandleFor(context),
        sliver: tabHeader,
      ),
    ],
    body: TabBarView(
      controller: controller,
      children: [
        for (var i = 0; i < controller.length; i++)
          Builder(builder: (context) => NotificationListener<ScrollUpdateNotification>(
            onNotification: (event) {
              // 仅在“帖子”主标签页（索引 0）纵向滚动距底部小于 200px 时触发分页加载
              if (i == 0 && controller.index == i && event.depth == 0 &&
                  event.metrics.axis == Axis.vertical && event.metrics.extentAfter < 200) {
                onLoadMore();
              }
              return false;
            },
            child: CustomScrollView(
              key: PageStorageKey(i),
              slivers: [
                SliverOverlapInjector(handle: NestedScrollView.sliverOverlapAbsorberHandleFor(context)),
                ...pageSlivers(i),
              ],
            ),
          )),
      ],
    ),
    )),
  ]);
}

/// 吸顶毛玻璃分段标签栏委托，固定高度 54px 并随 `TabController` 联动切换。
class _ProfileTabsDelegate extends SliverPersistentHeaderDelegate {
  const _ProfileTabsDelegate({
    required this.controller,
    required this.labels,
  });

  final TabController controller;
  final List<String> labels;

  @override
  double get minExtent => 54;

  @override
  double get maxExtent => 54;

  @override
  Widget build(
    BuildContext context,
    double shrinkOffset,
    bool overlapsContent,
  ) {
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.stickyHeader,
      borderRadius: BorderRadius.zero,
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
      child: AnimatedBuilder(animation: controller, builder: (context, _) => LiquidGlassSegmentedControl<int>(
        tabController: controller,
        options: labels.indexed.toList(),
        selected: controller.index,
        onSelect: controller.animateTo,
      )),
    );
  }

  @override
  bool shouldRebuild(covariant _ProfileTabsDelegate oldDelegate) =>
      oldDelegate.controller != controller ||
      oldDelegate.labels != labels;
}

/// 资料卡内单行带图标的辅助元信息项（如所在地、个人网站）。
class _MetaItem extends StatelessWidget {
  const _MetaItem({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 15, color: theme.colorScheme.onSurfaceVariant),
        const SizedBox(width: 4),
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 280),
          child: Text(
            text,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
            overflow: TextOverflow.ellipsis,
            maxLines: 1,
          ),
        ),
      ],
    );
  }
}

/// 资料卡内带滚动数字动画的单列统计项（关注数、粉丝数、帖子数）。
class _ProfileStat extends StatelessWidget {
  const _ProfileStat({required this.label, required this.value});
  final String label;
  final int value;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.baseline,
      textBaseline: TextBaseline.alphabetic,
      children: [
        AnimatedCount(
          count: value,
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

/// 主页可点击头像组件：有自定义头像 URL 时支持点击打开 `MediaLightbox` 大图预览。
class _ProfileAvatar extends StatelessWidget {
  const _ProfileAvatar({required this.url, required this.id, required this.name});
  final String? url;
  final int id;
  final String name;

  @override
  Widget build(BuildContext context) {
    final avatar = AppAvatar(url: url, seed: id, name: name, size: 80);
    // 无有效头像链接时仅展示默认占位头像，不绑定灯箱交互
    if (url == null || url!.trim().isEmpty) return avatar;
    final item = MediaLightboxItem(url: url!, heroTag: (context, id), altText: name);
    // 遵循系统“减少动态效果”偏好，开启时跳过 `Hero` 过渡动画
    return IconButton(padding: EdgeInsets.zero, tooltip: AppLocalizations.of(context).t('media.open'),
      onPressed: () => showMediaLightbox(context: context, items: [item]),
      icon: AppMotion.reduced(context) ? avatar : Hero(tag: item.heroTag!, child: avatar));
  }
}
