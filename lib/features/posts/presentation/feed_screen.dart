// 首页信息流页面，承载“推荐 / 关注 / 热门 / 小组”四个分栏的时间线浏览、分页加载、下拉刷新与发帖入口。
// 上下游交互：订阅 `tokenStoreProvider`、`postsApiProvider`、`groupsApiProvider` 与 `authSessionProvider`，
// 在账号切换、登出或后端地址变化时通过替换各分栏 `_FeedTabState` 实例隔离在途异步请求，防止跨会话数据串扰。

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/ai_conversation_link.dart';
import '../../../core/utils/group_post_link.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../groups/domain/group_models.dart';
import '../../groups/presentation/group_post_card.dart';
import '../domain/post_models.dart';
import 'post_card.dart';
import 'compose_post_screen.dart';
import 'report_dialog.dart';

/// 首页信息流顶部分栏枚举。
///
/// `following` 与 `groups` 依赖当前用户身份，未登录时展示登录引导态。
enum _HomeFeedTab {
  recommended,
  following,
  trending,
  groups;

  /// 该分栏是否必须登录后才能加载数据。
  bool get requiresAuth => this == following || this == groups;
}

/// 首页主信息流页面组件。
///
/// 结合可折叠液态玻璃顶栏、胶囊分段 Tab 导航、移动端自动显隐发帖按钮与回到顶部悬浮胶囊。
class FeedScreen extends ConsumerStatefulWidget {
  const FeedScreen({super.key});

  @override
  ConsumerState<FeedScreen> createState() => _FeedScreenState();
}

class _FeedScreenState extends ConsumerState<FeedScreen>
    with SingleTickerProviderStateMixin {
  /// 驱动顶部分段导航与 `TabBarView` 联动的控制器。
  late final TabController _tab;

  /// 解除 `tokenStoreProvider` 会话变更监听的清理回调。
  late final VoidCallback _stopSessionListener;

  /// 推荐/关注/热门三个帖子分栏各自独立的分页状态容器。
  final _postTabs = <_HomeFeedTab, _FeedTabState<V2Post>>{
    _HomeFeedTab.recommended: _FeedTabState(),
    _HomeFeedTab.following: _FeedTabState(),
    _HomeFeedTab.trending: _FeedTabState(),
  };

  /// 小组动态分栏的分页状态容器。
  _FeedTabState<V2GroupPost> _groups = _FeedTabState();

  /// 正在提交点赞的小组帖联合键 `(groupId, postId)`，用于防止连点并发提交。
  final _pendingGroupLikes = <(int, int)>{};

  /// 为每个分栏维护独立 `ScrollController`，便于切换后保留位置并支持一键回顶。
  final _tabControllers = <_HomeFeedTab, ScrollController>{
    for (final tab in _HomeFeedTab.values) tab: ScrollController(),
  };

  /// 移动端发帖悬浮按钮是否可见（向下滚动隐藏、向上滚动或触顶显示）。
  bool _fabVisible = true;

  /// 顶部“回到顶部”悬浮胶囊是否可见。
  bool _showTopPill = false;

  /// 当前激活的首页分栏。
  _HomeFeedTab get _selected => _HomeFeedTab.values[_tab.index];

  @override
  void initState() {
    super.initState();
    _tab = TabController(length: _HomeFeedTab.values.length, vsync: this);
    _tab.addListener(() {
      // 跳过切换动画中间态，仅在目标索引稳定后同步悬浮胶囊并触发懒加载。
      if (_tab.indexIsChanging) return;
      if (mounted) {
        final ctrl = _tabControllers[_selected];
        final offset = ctrl != null && ctrl.hasClients ? ctrl.offset : 0.0;
        setState(() => _showTopPill = offset > 360);
      }
      _load(_selected);
    });
    // 监听会话切换、API 客户端重建及登录状态变化，统一重置信息流避免脏数据残留。
    _stopSessionListener = ref
        .read(tokenStoreProvider)
        .listenSessionChanges(_resetFeed);
    ref.listenManual(postsApiProvider, (_, _) => _resetFeed());
    ref.listenManual(groupsApiProvider, (_, _) => _resetFeed());
    ref.listenManual(authSessionProvider, (previous, next) {
      if (previous?.isAuthenticated != next.isAuthenticated) _resetFeed();
    });
    _load(_selected);
  }

  @override
  void dispose() {
    _stopSessionListener();
    _tab.dispose();
    for (final controller in _tabControllers.values) {
      controller.dispose();
    }
    super.dispose();
  }

  /// 重置所有分栏状态并重新加载当前激活分栏。
  ///
  /// 通过重新创建 `_FeedTabState` 实例，使重置前发出的在途异步请求在 `_isCurrent` 检查中自动失效。
  void _resetFeed() {
    if (!mounted) return;
    setState(() {
      _postTabs.updateAll((_, _) => _FeedTabState());
      _groups = _FeedTabState();
      _pendingGroupLikes.clear();
    });
    unawaited(_load(_selected));
  }

  /// 校验指定分栏的 `state` 引用是否仍为当前有效会话下的最新状态对象。
  bool _isCurrent(_HomeFeedTab tab, Object state) =>
      mounted &&
      identical(tab == _HomeFeedTab.groups ? _groups : _postTabs[tab], state) &&
      !ref.read(tokenStoreProvider).isSessionChanging;

  /// 按分栏类型分发首屏加载或分页加载请求。
  Future<void> _load(_HomeFeedTab tab, {bool more = false}) async {
    if (tab.requiresAuth && !ref.read(authSessionProvider).isAuthenticated) {
      return;
    }
    if (tab == _HomeFeedTab.groups) {
      final api = ref.read(groupsApiProvider);
      return _readPage(
        tab,
        _groups,
        (page) => api.homeActivity(page: page),
        _groupKey,
        more,
      );
    }
    final api = ref.read(postsApiProvider);
    return _readPage(
      tab,
      _postTabs[tab]!,
      (page) => tab == _HomeFeedTab.trending
          ? api.getTrendingPage(page: page)
          : api.getFeed(mode: tab.name, page: page),
      (post) => post.postId,
      more,
    );
  }

  /// 通用分页加载引擎：负责防重复请求、按 `itemKey` 去重合并与区分首屏/下一页错误处理。
  Future<void> _readPage<T>(
    _HomeFeedTab tab,
    _FeedTabState<T> state,
    Future<PagedResult<T>> Function(int page) fetch,
    Object Function(T entry) itemKey,
    bool more,
  ) async {
    // 若状态已过期、正在加载、或满足“翻页无更多/首屏已加载”条件则直接跳过。
    if (!_isCurrent(tab, state) ||
        state.loading ||
        (more ? !state.hasMore : state.loaded)) {
      return;
    }
    setState(() {
      state.loading = true;
      state.error = null;
      state.nextPageFailed = false;
    });
    try {
      final next = more ? state.page + 1 : 1;
      final page = await fetch(next);
      if (!_isCurrent(tab, state)) return;
      if (!more) state.items.clear();
      // 基于唯一键去重，避免服务端新帖插入导致翻页边界出现重复条目。
      final seen = state.items.map(itemKey).toSet();
      state.items.addAll(page.items.where((entry) => seen.add(itemKey(entry))));
      state.page = next;
      state.loaded = true;
      state.hasMore = page.hasNext;
    } catch (error) {
      if (!_isCurrent(tab, state)) return;
      if (more) {
        // 翻页失败保留已有列表，仅标记失败态阻断自动滚底重触发，并只在当前分栏提示用户。
        state.nextPageFailed = true;
        if (_selected == tab) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(ErrorView.describe(context, error))),
          );
        }
      } else {
        state.error = error;
      }
    } finally {
      state.loading = false;
      if (_isCurrent(tab, state)) setState(() {});
    }
  }

  /// 平滑滚回当前分栏顶部并触发刷新；当系统开启减少动效时直接跳转至顶部。
  Future<void> _scrollToTopAndRefresh() async {
    final controller = _tabControllers[_selected];
    if (_showTopPill) {
      setState(() => _showTopPill = false);
    }
    if (controller != null && controller.hasClients && controller.offset > 0) {
      final dur = AppMotion.resolve(context, AppMotion.base);
      if (dur == Duration.zero) {
        controller.jumpTo(0);
      } else {
        await controller.animateTo(
          0,
          duration: dur,
          curve: AppMotion.glideCurve,
        );
      }
    }
    if (mounted) {
      await _refresh(_selected);
    }
  }

  /// 刷新指定分栏：在移动端触发触觉反馈，重置分栏状态实例并重新拉取第 1 页。
  Future<void> _refresh(_HomeFeedTab tab) async {
    if (!kIsWeb &&
        (defaultTargetPlatform == TargetPlatform.iOS ||
            defaultTargetPlatform == TargetPlatform.android)) {
      HapticFeedback.selectionClick();
    }
    setState(() {
      if (tab == _HomeFeedTab.groups) {
        _groups = _FeedTabState();
        _pendingGroupLikes.clear();
      } else {
        _postTabs[tab] = _FeedTabState();
      }
    });
    await _load(tab);
  }

  /// 弹出推荐算法说明底部弹窗。
  void _showRecommendedInfo() {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    showLiquidGlassBottomSheet<void>(
      context: context,
      builder: (context) => SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(24, 8, 24, 24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  l10n.t('feed.recommended_info_title'),
                  style: theme.textTheme.titleLarge?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  l10n.t('feed.recommended_explanation'),
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                    height: 1.5,
                  ),
                ),
              ],
            ),
          ),
      ),
    );
  }

  /// 打开独立发帖页面；发布成功后若推荐分栏仍有效且已加载，则将新帖去重后置顶插入。
  Future<void> _compose() async {
    if (!requireAuthenticatedAction(context, ref)) return;
    const tab = _HomeFeedTab.recommended;
    final state = _postTabs[tab]!;
    final created = await Navigator.of(context).push<V2Post>(
      MaterialPageRoute(builder: (_) => const ComposePostScreen()),
    );
    if (created != null && _isCurrent(tab, state) && state.loaded) {
      setState(() {
        state.items.removeWhere((post) => post.postId == created.postId);
        state.items.insert(0, created);
      });
    }
  }

  /// 生成小组动态条目的联合唯一标识 `(groupId, postId)`。
  (int, int) _groupKey(V2GroupPost post) => (post.groupId, post.postId);

  /// 切换小组帖点赞状态；提交期间加锁防连点，遇 404（已被删除）时自动移出列表。
  Future<void> _likeGroupPost(
    _FeedTabState<V2GroupPost> state,
    V2GroupPost post,
  ) async {
    const tab = _HomeFeedTab.groups;
    final key = _groupKey(post);
    if (!_isCurrent(tab, state) ||
        _pendingGroupLikes.contains(key) ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    setState(() => _pendingGroupLikes.add(key));
    try {
      final receipt = await ref
          .read(groupsApiProvider)
          .setGroupPostLikeStatus(
            groupId: post.groupId,
            postId: post.postId,
            liked: !post.isLikedByMe,
          );
      if (!_isCurrent(tab, state)) return;
      final index = state.items.indexWhere((item) => _groupKey(item) == key);
      if (index >= 0) {
        setState(
          () => state.items[index] = state.items[index].copyWith(
            isLikedByMe: receipt.liked,
            likesCount: receipt.count,
          ),
        );
      }
    } catch (error) {
      if (!_isCurrent(tab, state)) return;
      // 服务端返回 404 说明原小组帖已不存在，直接从当前时间线剔除。
      if (error is ApiException && error.isNotFound) {
        setState(
          () => state.items.removeWhere((item) => _groupKey(item) == key),
        );
      }
      if (_selected == tab) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (_isCurrent(tab, state)) {
        setState(() => _pendingGroupLikes.remove(key));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final session = ref.watch(authSessionProvider);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isWide = AppBreakpoints.isMedium(context);

    // 计算底部悬浮导航栏（Dock）占用的额外安全留白，避免移动端 FAB 被遮挡。
    final mqPadding = MediaQuery.paddingOf(context);
    final mqViewPadding = MediaQuery.viewPaddingOf(context);
    final dockInset = (mqPadding.bottom - mqViewPadding.bottom).clamp(
      0.0,
      200.0,
    );

    // 顶栏右侧快捷入口：推荐流说明（仅推荐页显示）、AI 知识库、AI 写作助手与发现搜索。
    final headerActions = <Widget>[
      if (_selected == _HomeFeedTab.recommended)
        LiquidGlassIconButton(
          key: const Key('feed-recommended-info-button'),
          tooltip: l10n.t('feed.recommended_explanation'),
          icon: Icon(
            Icons.info_outline_rounded,
            size: 19,
            color: scheme.onSurfaceVariant,
          ),
          onPressed: _showRecommendedInfo,
        ),
      LiquidGlassIconButton(
        key: const Key('feed-ai-knowledge-button'),
        tooltip: l10n.t('ai.knowledge.title'),
        icon: const Icon(Icons.library_books_outlined),
        onPressed: () {
          if (requireAuthenticatedAction(context, ref)) {
            openAiConversation(context, knowledge: true);
          }
        },
      ),
      LiquidGlassIconButton(
        key: const Key('feed-ai-writing-button'),
        tooltip: l10n.t('ai.writing.title'),
        icon: const Icon(Icons.auto_awesome_outlined),
        onPressed: () {
          if (requireAuthenticatedAction(context, ref)) {
            openAiConversation(context);
          }
        },
      ),
      LiquidGlassIconButton(
        key: const Key('feed-search-button'),
        tooltip: l10n.t('tab.discover'),
        icon: const Icon(Icons.search_rounded),
        onPressed: () => context.push('/discover'),
      ),
    ];

    return Scaffold(
      extendBodyBehindAppBar: true,
      backgroundColor: social.surfaceBase,
      // 移动端展示随滚动方向滑入/滑出的悬浮发帖按钮；宽屏布局由外层导航栏提供发帖入口。
      floatingActionButton: isWide
          ? null
          : Padding(
              padding: EdgeInsets.only(bottom: dockInset, right: 4),
              child: AnimatedSlide(
                offset: _fabVisible ? Offset.zero : const Offset(0, 1.8),
                duration: AppMotion.resolve(context, AppMotion.glide),
                curve: AppMotion.curve,
                child: AnimatedScale(
                  scale: _fabVisible ? 1.0 : 0.72,
                  duration: AppMotion.resolve(context, AppMotion.glide),
                  curve: AppMotion.curve,
                  child: LiquidGlassFab(
                    label: l10n.t('common.post'),
                    icon: Icons.edit_rounded,
                    onPressed: _compose,
                  ),
                ),
              ),
            ),
      // 监听纵向滚动增量动态控制移动端发帖 FAB 的显示与隐藏。
      body: NotificationListener<ScrollUpdateNotification>(
        onNotification: (n) {
          if (isWide || n.metrics.axis != Axis.vertical) return false;
          final delta = n.scrollDelta ?? 0;
          if (delta > 10 && _fabVisible) {
            setState(() => _fabVisible = false);
          } else if ((delta < -10 || n.metrics.pixels <= 16) && !_fabVisible) {
            setState(() => _fabVisible = true);
          }
          return false;
        },
        child: NestedScrollView(
          floatHeaderSlivers: true,
          headerSliverBuilder: (context, innerBoxIsScrolled) => [
            SliverAppBar(
              floating: true,
              snap: true,
              pinned: true,
              elevation: 0,
              scrolledUnderElevation: 0,
              backgroundColor: Colors.transparent,
              forceMaterialTransparency: true,
              flexibleSpace: const ScrollingGlassHeader(),
              leadingWidth: isWide ? null : 54,
              leading: isWide
                  ? null
                  : Padding(
                      padding: const EdgeInsets.only(left: 16),
                      child: Center(
                        child: Container(
                          width: 32,
                          height: 32,
                          decoration: BoxDecoration(
                            color: scheme.primary,
                            borderRadius: BorderRadius.circular(10),
                          ),
                          alignment: Alignment.center,
                          child: Icon(
                            Icons.pets_rounded,
                            size: 17,
                            color: scheme.onPrimary,
                          ),
                        ),
                      ),
                    ),
              titleSpacing: isWide ? 0 : 8,
              title: isWide
                  ? Align(
                      alignment: Alignment.center,
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(
                          maxWidth: AppBreakpoints.contentMaxWidth,
                        ),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 16),
                          child: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  l10n.t('tab.home'),
                                  style: theme.textTheme.titleLarge?.copyWith(
                                    fontSize: 18,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                              for (var i = 0; i < headerActions.length; i++) ...[
                                if (i > 0) const SizedBox(width: 8),
                                headerActions[i],
                              ],
                            ],
                          ),
                        ),
                      ),
                    )
                  : Text(
                      l10n.t('app.title'),
                      style: theme.textTheme.titleLarge?.copyWith(
                        fontSize: 18,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
              actions: isWide
                  ? null
                  : [
                      for (var i = 0; i < headerActions.length; i++) ...[
                        if (i > 0) const SizedBox(width: 6),
                        headerActions[i],
                      ],
                      const SizedBox(width: 12),
                    ],
              bottom: PreferredSize(
                preferredSize: const Size.fromHeight(54),
                child: Align(
                  alignment: Alignment.center,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(
                      maxWidth: AppBreakpoints.contentMaxWidth,
                    ),
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
                      child: _CapsuleSegmentedTabs(
                        controller: _tab,
                        labels: [
                          for (final tab in _HomeFeedTab.values)
                            l10n.t('feed.tab.${tab.name}'),
                        ],
                        onSelect: (idx) => _load(_HomeFeedTab.values[idx]),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
          body: Stack(
            children: [
              // 四个分栏的时间线主体内容。
              TabBarView(
                controller: _tab,
                children: [
                  for (final tab in _HomeFeedTab.values)
                    _buildFeedTab(tab, session),
                ],
              ),
              // 顶部“回到顶部并刷新”悬浮胶囊，隐藏态下通过 `IgnorePointer` 透传手势。
              Positioned(
                top: 10,
                left: 0,
                right: 0,
                child: IgnorePointer(
                  ignoring: !_showTopPill,
                  child: Center(
                    child: AnimatedSlide(
                      offset: _showTopPill
                          ? Offset.zero
                          : const Offset(0, -0.8),
                      duration: AppMotion.resolve(context, AppMotion.base),
                      curve: AppMotion.glideCurve,
                      child: AnimatedOpacity(
                        opacity: _showTopPill ? 1.0 : 0.0,
                        duration: AppMotion.resolve(context, AppMotion.fast),
                        child: LiquidGlassSurface(
                          preset: LiquidGlassPreset.floatingIsland,
                          borderRadius: BorderRadius.circular(AppRadius.pill),
                          interactive: true,
                          child: InkWell(
                            borderRadius: BorderRadius.circular(AppRadius.pill),
                            onTap: _scrollToTopAndRefresh,
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 14,
                                vertical: 8,
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    Icons.arrow_upward_rounded,
                                    size: 15,
                                    color: scheme.primary,
                                  ),
                                  const SizedBox(width: 6),
                                  Text(
                                    l10n.t('feed.back_to_top'),
                                    style: theme.textTheme.labelMedium
                                        ?.copyWith(
                                          color: scheme.primary,
                                          fontWeight: FontWeight.w600,
                                        ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 构建指定分栏的视图：未登录鉴权分栏展示登录引导，已通过时渲染小组流或普通帖子流。
  Widget _buildFeedTab(_HomeFeedTab tab, AuthSessionState session) {
    final l10n = AppLocalizations.of(context);
    if (tab.requiresAuth && !session.isAuthenticated) {
      if (session.loading) return const LoadingView();
      return EmptyView(
        message: l10n.t(
          tab == _HomeFeedTab.groups
              ? 'feed.groups_auth_required'
              : 'feed.following_auth_required',
        ),
        icon: tab == _HomeFeedTab.groups
            ? Icons.groups_outlined
            : Icons.person_add_alt_1_outlined,
        actionLabel: l10n.t('auth.login'),
        onAction: () => context.push('/auth/login'),
      );
    }
    if (tab == _HomeFeedTab.groups) {
      final state = _groups;
      return _buildTimeline(
        tab,
        state,
        (post) => SurfaceCard(
          radius: AppRadius.card,
          padding: EdgeInsets.zero,
          child: GroupPostCard(
            key: ValueKey(_groupKey(post)),
            post: post,
            groupName: post.groupName,
            showModerationActions: false,
            onTap: () {
              if (!_isCurrent(tab, state)) return;
              context.push(
                groupPostLocation((
                  groupId: post.groupId,
                  postId: post.postId,
                  commentId: null,
                )),
              );
            },
            onLike: _pendingGroupLikes.contains(_groupKey(post))
                ? null
                : () => _likeGroupPost(state, post),
            onReport: () => showReportDialog(
              context,
              ref,
              targetType: 'group_post',
              targetId: post.postId,
            ),
          ),
        ),
      );
    }
    final state = _postTabs[tab]!;
    return _buildTimeline(
      tab,
      state,
      (post) => PostCard(
        key: ValueKey(post.postId),
        post: post,
        avatarHeroTag: 'feed-${tab.name}-${post.postId}',
        // 某帖子在任一分栏发生状态变化（点赞/收藏/编辑）时，同步更新所有已加载帖子分栏中的副本。
        onChanged: (updated) {
          if (!_isCurrent(tab, state)) return;
          setState(() {
            for (final page in _postTabs.values) {
              final index = page.items.indexWhere(
                (item) => item.postId == updated.postId,
              );
              if (index >= 0) page.items[index] = updated;
            }
          });
        },
        // 帖子删除后从全部分栏中同步剔除，防止切换 Tab 时看到已删内容。
        onDeleted: () {
          if (!_isCurrent(tab, state)) return;
          setState(() {
            for (final page in _postTabs.values) {
              page.items.removeWhere((item) => item.postId == post.postId);
            }
          });
        },
        // 推荐分栏提交负反馈后主动刷新推荐流。
        onRecommendationFeedback: tab == _HomeFeedTab.recommended
            ? () {
                if (_isCurrent(tab, state)) unawaited(_refresh(tab));
              }
            : null,
        onReport: () => showReportDialog(
          context,
          ref,
          targetType: 'post',
          targetId: post.postId,
        ),
      ),
    );
  }

  /// 构建通用时间线容器：封装首屏骨架过渡、下拉刷新、滚底预加载与回到顶部胶囊的滞回阈值控制。
  Widget _buildTimeline<T>(
    _HomeFeedTab tab,
    _FeedTabState<T> state,
    Widget Function(T item) buildItem,
  ) {
    final l10n = AppLocalizations.of(context);
    final scheme = Theme.of(context).colorScheme;
    // 首屏加载中且尚无缓存数据时展示骨架占位列表。
    if (state.loading && state.items.isEmpty) {
      return SkeletonCrossFade(loading: true, child: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView.builder(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 108),
            physics: const NeverScrollableScrollPhysics(),
            itemCount: 6,
            itemBuilder: (_, _) => Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: PostSkeleton(animate: _selected == tab),
            ),
          ),
        ),
      ));
    }
    final messageCount = state.items.isEmpty && !state.hasMore ? 1 : 0;
    return SkeletonCrossFade(loading: false, child: Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: const BoxConstraints(
          maxWidth: AppBreakpoints.contentMaxWidth,
        ),
        child: RefreshIndicator(
          color: scheme.primary,
          onRefresh: () => _refresh(tab),
          child: NotificationListener<ScrollNotification>(
            onNotification: (n) {
              if (n.depth == 0 &&
                  n.metrics.axis == Axis.vertical &&
                  _selected == tab) {
                // 采用滞回区间（>360 显示、<=240 隐藏）防止在临界位置微滚导致胶囊闪烁。
                final wantPill = n.metrics.pixels > 360;
                if (wantPill && !_showTopPill) {
                  setState(() => _showTopPill = true);
                } else if (!wantPill &&
                    n.metrics.pixels <= 240 &&
                    _showTopPill) {
                  setState(() => _showTopPill = false);
                }
                // 距底部不足 200px 且上次翻页未失败时自动加载下一页；失败态需用户手动点击重试。
                if (!state.nextPageFailed &&
                    n.metrics.pixels >= n.metrics.maxScrollExtent - 200) {
                  _load(tab, more: true);
                }
              }
              return false;
            },
            child: ListView.builder(
              controller: _tabControllers[tab],
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 108),
              physics: const AlwaysScrollableScrollPhysics(),
              itemCount:
                  state.items.length + messageCount + (state.hasMore ? 1 : 0),
              itemBuilder: (context, index) {
                if (index < state.items.length) {
                  return Padding(
                    padding: const EdgeInsets.only(bottom: 12),
                    child: StaggeredEntrance(
                      index: index,
                      child: buildItem(state.items[index]),
                    ),
                  );
                }
                if (state.loading) {
                  return const Padding(
                    padding: EdgeInsets.all(24),
                    child: Center(child: CircularProgressIndicator()),
                  );
                }
                if (state.error case final error?) {
                  return ErrorView(error: error, onRetry: () => _load(tab));
                }
                if (state.hasMore) {
                  return Padding(
                    padding: const EdgeInsets.all(14),
                    child: Center(
                      child: OutlinedButton(
                        onPressed: () => _load(tab, more: true),
                        child: Text(
                          l10n.t(
                            state.nextPageFailed
                                ? 'common.retry'
                                : 'feed.load_more',
                          ),
                        ),
                      ),
                    ),
                  );
                }
                return EmptyView(message: l10n.t('feed.empty'));
              },
            ),
          ),
        ),
      ),
    ));
  }
}

/// 绑定 `TabController` 驱动滑块动画的液态玻璃胶囊分段标签栏。
class _CapsuleSegmentedTabs extends StatelessWidget {
  const _CapsuleSegmentedTabs({
    required this.controller,
    required this.labels,
    required this.onSelect,
  });

  /// 与 `TabBarView` 共享的标签控制器。
  final TabController controller;

  /// 各分栏的展示文案列表。
  final List<String> labels;

  /// 点击选项后触发的回调，用于触发目标分栏懒加载。
  final ValueChanged<int> onSelect;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) => LiquidGlassSegmentedControl<int>(
        options: labels.indexed.toList(),
        tabController: controller,
        selected: controller.index,
        onSelect: (index) {
          if (controller.index != index) controller.animateTo(index);
          onSelect(index);
        },
      ),
    );
  }
}

/// 单个信息流分栏的列表与分页状态模型。
///
/// 每次刷新或会话重置都会替换整个对象实例，配合 `identical` 引用比对自然隔离过期异步回调。
class _FeedTabState<T> {
  /// 已加载并去重后的当前分栏条目列表。
  final List<T> items = [];

  /// 已成功加载的最新页码（从 1 开始，0 表示尚未加载）。
  int page = 0;

  /// 服务端是否还有下一页数据。
  bool hasMore = false;

  /// 首屏是否至少成功加载过一次。
  bool loaded = false;

  /// 当前是否处于首屏或分页请求进行中。
  bool loading = false;

  /// 上一次加载下一页是否失败；为 `true` 时暂停自动滚底加载，改为展示手动重试按钮。
  bool nextPageFailed = false;

  /// 首屏加载失败的异常对象。
  Object? error;
}
