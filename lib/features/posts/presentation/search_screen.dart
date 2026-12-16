// 发现与搜索页面，提供帖子关键词搜索、用户发现搜索、实时匹配标签栏、本地搜索历史与热门标签推荐。
// 上下游交互：对接 `postsApiProvider`、`authSessionProvider`、`tokenStoreProvider` 与 `SharedPreferences`，
// 通过 `_postRequest` 和 `_tagRequest` 递增代次计数器拦截过期并发响应，并在切号或 API 切换时重置搜索结果。

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../search/presentation/global_search_results.dart';
import '../../users/presentation/user_discovery_results.dart';
import '../domain/post_models.dart';
import 'post_card.dart';
import 'report_dialog.dart';

/// 发现与搜索页面组件。
///
/// 支持通过路由传入 `initialQuery` 自动执行首次搜索，并可在“帖子”与“用户”两个分栏间切换。
class SearchScreen extends ConsumerStatefulWidget {
  const SearchScreen({super.key, this.initialQuery});

  /// 可选的初始搜索词；非空时在页面挂载或参数变更时自动触发查询。
  final String? initialQuery;

  @override
  ConsumerState<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends ConsumerState<SearchScreen> {
  /// 本地持久化最近搜索历史所使用的 `SharedPreferences` 键名。
  static const _recentSearchesKey = 'nekotribe.recent_searches';

  /// 顶栏搜索输入控制器。
  final _controller = TextEditingController();

  /// 搜索框焦点节点，用于驱动聚焦边框与背景色过渡动画。
  final _searchFocus = FocusNode();

  /// 搜索框当前是否获得输入焦点。
  bool _isFocused = false;

  /// 最近搜索关键词列表（最多保留 6 条）。
  List<String> _recentSearches = [];

  /// 当前帖子搜索命中的结果列表。
  List<V2Post> _posts = [];

  /// 发现初始态展示的热门话题标签列表（仅已登录用户拉取）。
  List<V2TagItem> _trendingTags = [];

  /// 与当前搜索词匹配的关联话题标签（展示在结果流顶部横向滚动条）。
  List<V2TagItem> _matchingTags = [];

  /// 首屏搜索请求进行中标志。
  bool _loading = false;

  /// 分页加载更多请求进行中标志。
  bool _loadingMore = false;

  /// 是否已完成至少一次搜索（用于区分初始发现页与搜索空结果态）。
  bool _hasSearched = false;

  /// 帖子搜索结果是否还有下一页。
  bool _hasNext = false;

  /// 当前已加载的帖子搜索页码。
  int _page = 1;

  /// 最近一次提交并生效的帖子查询关键词，供翻页与会话重置后重载使用。
  String _lastQuery = '';

  /// 当前是否激活“用户”搜索分栏（`false` 为帖子分栏）。
  bool _showUsers = false;

  /// 传递给 `UserDiscoveryResults` 的用户搜索词快照。
  String _accountQuery = '';

  /// 首屏搜索失败时的异常对象。
  Object? _error;

  /// 帖子搜索与匹配标签共享的请求代次计数器，用于丢弃过期并发响应。
  int _postRequest = 0;

  /// 热门标签拉取的请求代次计数器。
  int _tagRequest = 0;

  /// 解除 `tokenStoreProvider` 会话监听的清理回调。
  late final VoidCallback _stopSessionListener;

  @override
  void initState() {
    super.initState();
    _controller.addListener(_onQueryChanged);
    _searchFocus.addListener(_onFocusChanged);
    final query = widget.initialQuery?.trim();
    if (query != null && query.isNotEmpty) {
      _controller.text = query;
    }
    // 监听会话变更与 API 客户端重建，防止切换账号后残留原账号权限下的搜索结果。
    _stopSessionListener = ref
        .read(tokenStoreProvider)
        .listenSessionChanges(_resetOwner);
    ref.listenManual(postsApiProvider, (_, _) => _resetOwner());
    // 登录态切换时同步拉取或清空热门标签（热门标签接口需登录鉴权）。
    ref.listenManual(authSessionProvider, (prev, next) {
      if (!mounted) return;
      if (next.isAuthenticated && prev?.isAuthenticated != true) {
        unawaited(_loadTrending());
      } else if (!next.isAuthenticated && prev?.isAuthenticated == true) {
        setState(() {
          _tagRequest++;
          _trendingTags = [];
        });
      }
    });
    if (ref.read(authSessionProvider).isAuthenticated) {
      unawaited(_loadTrending());
    }
    unawaited(_loadRecentSearches());
    // 延后到微任务执行初始查询，避免在 `initState` 同步阶段触发状态更新冲突。
    if (_controller.text.isNotEmpty) {
      scheduleMicrotask(() {
        if (mounted) unawaited(_search());
      });
    }
  }

  @override
  void didUpdateWidget(covariant SearchScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    final next = widget.initialQuery?.trim() ?? '';
    final previous = oldWidget.initialQuery?.trim() ?? '';
    if (next != previous) {
      _controller.text = next;
      if (next.isNotEmpty) _submitSearch();
    }
  }

  @override
  void dispose() {
    _stopSessionListener();
    _searchFocus.removeListener(_onFocusChanged);
    _searchFocus.dispose();
    _controller.removeListener(_onQueryChanged);
    _controller.dispose();
    super.dispose();
  }

  /// 同步搜索框焦点态以更新顶栏输入框的边框与底色高亮。
  void _onFocusChanged() {
    if (!mounted) return;
    if (_isFocused != _searchFocus.hasFocus) {
      setState(() => _isFocused = _searchFocus.hasFocus);
    }
  }

  /// 从本地 `SharedPreferences` 读取最多 6 条历史搜索词，读失败时静默降级。
  Future<void> _loadRecentSearches() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final items = prefs.getStringList(_recentSearchesKey);
      if (!mounted || items == null) return;
      setState(() => _recentSearches = items.take(6).toList());
    } catch (_) {}
  }

  /// 将新搜索词去重并置顶记录至最近搜索（上限 6 条）后异步落盘。
  Future<void> _recordRecentSearch(String query) async {
    final trimmed = query.trim();
    if (trimmed.isEmpty) return;
    final next = [
      trimmed,
      ..._recentSearches.where((item) => item != trimmed),
    ].take(6).toList();
    if (mounted) setState(() => _recentSearches = next);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setStringList(_recentSearchesKey, next);
    } catch (_) {}
  }

  /// 删除单条最近搜索记录并同步更新持久化存储。
  Future<void> _removeRecentSearch(String query) async {
    final next = _recentSearches.where((item) => item != query).toList();
    if (mounted) setState(() => _recentSearches = next);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setStringList(_recentSearchesKey, next);
    } catch (_) {}
  }

  /// 清空全部最近搜索记录。
  Future<void> _clearRecentSearches() async {
    if (mounted) setState(() => _recentSearches = []);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove(_recentSearchesKey);
    } catch (_) {}
  }

  /// 监听输入变化：当搜索词被完全清空时立即重置结果态，回到最近搜索与热门标签发现页。
  void _onQueryChanged() {
    if (!mounted) return;
    setState(() {
      if (_controller.text.trim().isEmpty) {
        _clearPostResults();
        _lastQuery = '';
        _accountQuery = '';
      }
    });
  }

  /// 清空搜索输入框（由 `_onQueryChanged` 联动重置查询状态）。
  void _clearSearch() {
    _controller.clear();
  }

  /// 递增 `_postRequest` 作废在途搜索请求，并清空帖子列表、匹配标签与分页状态。
  void _clearPostResults() {
    _postRequest++;
    _posts = [];
    _matchingTags = [];
    _hasSearched = false;
    _error = null;
    _page = 1;
    _hasNext = false;
    _loading = false;
    _loadingMore = false;
  }

  /// 会话归属或后端 API 实例变更时清空现有结果，并在会话稳定后重拉热门标签与上次查询。
  void _resetOwner() {
    if (!mounted) return;
    setState(() {
      _tagRequest++;
      _trendingTags = [];
      _clearPostResults();
    });
    if (ref.read(tokenStoreProvider).isSessionChanging) return;
    if (ref.read(authSessionProvider).isAuthenticated) {
      unawaited(_loadTrending());
    }
    if (_lastQuery.isNotEmpty) unawaited(_search(query: _lastQuery));
  }

  /// 提交当前搜索词：写入历史并按当前激活分栏分别触发用户检索或帖子搜索。
  void _submitSearch() {
    final q = _controller.text.trim();
    if (q.isNotEmpty) unawaited(_recordRecentSearch(q));
    if (_showUsers) {
      setState(() => _accountQuery = q);
    } else {
      unawaited(_search());
    }
  }

  /// 拉取热门话题标签（仅已登录且非会话切换期执行），通过 `_tagRequest` 过滤过期响应。
  Future<void> _loadTrending() async {
    if (ref.read(tokenStoreProvider).isSessionChanging ||
        !ref.read(authSessionProvider).isAuthenticated) {
      return;
    }
    final request = ++_tagRequest;
    try {
      final tags = await ref.read(postsApiProvider).getTrendingTags();
      if (!mounted || request != _tagRequest) return;
      setState(() => _trendingTags = tags);
    } catch (_) {}
  }

  /// 执行第 1 页帖子搜索；已登录时并行拉取关联匹配标签，并通过递增 `_postRequest` 隔离并发。
  Future<void> _search({String? query}) async {
    final q = query ?? _controller.text.trim();
    if (q.isEmpty || ref.read(tokenStoreProvider).isSessionChanging) return;
    final request = ++_postRequest;
    setState(() {
      _lastQuery = q;
      _posts = [];
      _matchingTags = [];
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    if (ref.read(authSessionProvider).isAuthenticated) {
      unawaited(_searchTags(q, request));
    }
    try {
      final result = await ref
          .read(postsApiProvider)
          .searchPosts(query: q, page: 1);
      if (!mounted || request != _postRequest) return;
      setState(() {
        _posts = result.items;
        _hasSearched = true;
        _page = 1;
        _hasNext = result.hasNext;
        _loading = false;
      });
    } catch (e) {
      if (!mounted || request != _postRequest) return;
      setState(() {
        _error = e;
        _hasSearched = true;
        _loading = false;
      });
    }
  }

  /// 并行检索与关键词匹配的话题标签；与主帖子请求共享 `request` 代次，失败时静默降级。
  Future<void> _searchTags(String query, int request) async {
    try {
      final tags = await ref.read(postsApiProvider).searchTags(query);
      if (!mounted || request != _postRequest) return;
      setState(() => _matchingTags = tags);
    } catch (_) {
      // Posts remain available if tag search fails.
    }
  }

  /// 加载下一页帖子搜索结果并按 `postId` 去重合并，防止翻页期间内容漂移产生重复卡片。
  Future<void> _loadMore() async {
    if (_loading || _loadingMore || !_hasNext || _lastQuery.isEmpty) return;
    if (ref.read(tokenStoreProvider).isSessionChanging) return;
    final request = _postRequest;
    setState(() => _loadingMore = true);
    final next = _page + 1;
    try {
      final result = await ref
          .read(postsApiProvider)
          .searchPosts(query: _lastQuery, page: next);
      if (!mounted || request != _postRequest) return;
      setState(() {
        final existing = _posts.map((p) => p.postId).toSet();
        final fresh = result.items
            .where((p) => existing.add(p.postId))
            .toList();
        _posts = [..._posts, ...fresh];
        _page = next;
        _hasNext = result.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted || request != _postRequest) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 优先交由 `go_router` 处理常规返回栈；若处于深链直达且无可出栈路由，则提供回到首页的兜底返回按钮。
  /// Prefer go_router canPop when available; fall back to Navigator for tests.
  Widget? _searchLeading(BuildContext context) {
    final router = GoRouter.maybeOf(context);
    if (router == null) return null;
    if (router.canPop()) return null;
    return IconButton(
      tooltip: MaterialLocalizations.of(context).backButtonTooltip,
      icon: const Icon(Icons.arrow_back),
      onPressed: () => context.go('/feed'),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    return Scaffold(
      backgroundColor: social.surfaceBase,
      appBar: AppBar(
        backgroundColor: social.glassSurface,
        elevation: 0,
        scrolledUnderElevation: 0,
        leading: _searchLeading(context),
        titleSpacing: 0,
        actions: [
          if (globalSearchEnabled)
            TextButton(
              onPressed: _controller.text.isEmpty
                  ? null
                  : () => context.push(
                      '/discover/results',
                      extra: _controller.text,
                    ),
              child: Text(l10n.t('search.global')),
            ),
        ],
        title: AnimatedContainer(
          duration: AppMotion.resolve(context, AppMotion.fast),
          curve: AppMotion.glideCurve,
          margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          padding: const EdgeInsets.symmetric(horizontal: 14),
          decoration: BoxDecoration(
            color: _isFocused ? social.surfaceCard : social.surfaceSubtle,
            borderRadius: BorderRadius.circular(AppRadius.pill),
            border: _isFocused
                ? Border.all(
                    color: scheme.primary.withValues(alpha: 0.45),
                    width: 1,
                  )
                : null,
          ),
          child: Row(
            children: [
              Icon(
                Icons.search_rounded,
                size: 19,
                color: _isFocused ? scheme.primary : scheme.onSurfaceVariant,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: TextField(
                  controller: _controller,
                  focusNode: _searchFocus,
                  decoration: InputDecoration(
                    hintText: l10n.t('common.search'),
                    border: InputBorder.none,
                    enabledBorder: InputBorder.none,
                    focusedBorder: InputBorder.none,
                    isDense: true,
                    filled: false,
                    contentPadding: const EdgeInsets.symmetric(vertical: 10),
                  ),
                  textInputAction: TextInputAction.search,
                  onSubmitted: (_) => _submitSearch(),
                ),
              ),
              if (_controller.text.isNotEmpty)
                IconButton(
                  key: const Key('search-clear-button'),
                      tooltip: l10n.t('search.clear_query'),
                  visualDensity: VisualDensity.compact,
                  iconSize: 18,
                  onPressed: _clearSearch,
                  icon: const Icon(Icons.close_rounded),
                ),
            ],
          ),
        ),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: Column(
            children: [
              // 顶部“帖子 / 用户”滑动胶囊分段切换条。
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
                child: Container(
                  height: 40,
                  padding: const EdgeInsets.all(4),
                  decoration: BoxDecoration(
                    color: social.surfaceSubtle,
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                  ),
                  child: Stack(
                    children: [
                      AnimatedAlign(
                        alignment: _showUsers
                            ? Alignment.centerRight
                            : Alignment.centerLeft,
                        duration: AppMotion.resolve(context, AppMotion.glide),
                        curve: AppMotion.glideCurve,
                        child: FractionallySizedBox(
                          widthFactor: 0.5,
                          heightFactor: 1,
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              color: social.surfaceCard,
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              boxShadow: isDark
                                  ? const <BoxShadow>[]
                                  : const <BoxShadow>[
                                      BoxShadow(
                                        color: Color(0x0F0F172A),
                                        blurRadius: 4,
                                        offset: Offset(0, 1),
                                      ),
                                    ],
                            ),
                          ),
                        ),
                      ),
                      Row(
                        children: [
                          Expanded(
                            child: _SearchTabButton(
                              label: l10n.t('search.posts'),
                              selected: !_showUsers,
                              onTap: () => setState(() => _showUsers = false),
                            ),
                          ),
                          Expanded(
                            child: _SearchTabButton(
                              label: l10n.t('search.users'),
                              selected: _showUsers,
                              onTap: () => setState(() {
                                _showUsers = true;
                                _accountQuery = _controller.text.trim();
                              }),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              // 帖子搜索态下展示与当前查询词匹配的关联标签横向列表。
              if (!_showUsers && _matchingTags.isNotEmpty)
                SizedBox(
                  height: 48,
                  child: ListView.separated(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 16,
                      vertical: 4,
                    ),
                    scrollDirection: Axis.horizontal,
                    itemCount: _matchingTags.length,
                    separatorBuilder: (_, _) => const SizedBox(width: 8),
                    itemBuilder: (_, index) => _tagChip(_matchingTags[index]),
                  ),
                ),
              Expanded(
                child: _showUsers
                    ? _userResults(l10n)
                    : _postResults(l10n, theme),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 构建单个话题标签芯片，点击跳转至对应标签聚合页。
  Widget _tagChip(V2TagItem tag) {
    final social = SocialColors.of(context);
    final theme = Theme.of(context);
    return ActionChip(
      side: BorderSide.none,
      shape: const StadiumBorder(),
      backgroundColor: social.surfaceCard,
      labelStyle: theme.textTheme.labelMedium?.copyWith(
        fontWeight: FontWeight.w500,
      ),
      label: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 180),
        child: Text('#${tag.name}', maxLines: 1, overflow: TextOverflow.ellipsis),
      ),
      onPressed: () => context.push('/tags/${Uri.encodeComponent(tag.name)}'),
    );
  }

  /// 构建帖子搜索分栏主体：依次处理首屏骨架、错误重试、分页结果流、空搜索态及默认发现页（历史 + 热门标签）。
  Widget _postResults(AppLocalizations l10n, ThemeData theme) {
    final social = SocialColors.of(context);
    return SkeletonCrossFade(loading: _loading, child: _loading
        ? ListView(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 108),
            children: [
              for (var i = 0; i < 4; i++) ...[
                const PostSkeleton(),
                if (i < 3) const SizedBox(height: 12),
              ],
            ],
          )
        : _error != null
        ? ErrorView(error: _error!, onRetry: _search)
        : _posts.isNotEmpty
        ? NotificationListener<ScrollNotification>(
            onNotification: (n) {
              if (n.metrics.pixels >= n.metrics.maxScrollExtent - 200) {
                unawaited(_loadMore());
              }
              return false;
            },
            child: ListView.separated(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 108),
              itemCount: _posts.length + (_hasNext ? 1 : 0),
              separatorBuilder: (_, _) => const SizedBox(height: 12),
              itemBuilder: (_, i) {
                if (i >= _posts.length) {
                  return const Padding(
                    padding: EdgeInsets.all(24),
                    child: Center(child: CircularProgressIndicator()),
                  );
                }
                final p = _posts[i];
                final request = _postRequest;
                return PostCard(
                  key: ValueKey(p.postId),
                  post: p,
                  onChanged: (updated) {
                    if (!mounted || request != _postRequest) return;
                    final index = _posts.indexWhere(
                      (item) => item.postId == p.postId,
                    );
                    if (index >= 0) setState(() => _posts[index] = updated);
                  },
                  onDeleted: () {
                    if (!mounted || request != _postRequest) return;
                    setState(
                      () =>
                          _posts.removeWhere((item) => item.postId == p.postId),
                    );
                  },
                  onReport: () => showReportDialog(
                    context,
                    ref,
                    targetType: 'post',
                    targetId: p.postId,
                  ),
                );
              },
            ),
          )
        : _hasSearched
        ? EmptyView(message: l10n.t('search.empty'))
        : ListView(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 108),
            children: [
              // 最近搜索历史卡片：支持点击快捷重搜、逐条删除或一键清空。
              if (_recentSearches.isNotEmpty) ...[
                SurfaceCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          Text(
                            l10n.t('search.recent'),
                            style: theme.textTheme.titleSmall?.copyWith(
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          TextButton(
                            onPressed: _clearRecentSearches,
                            style: TextButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                            ),
                            child: Text(
                              l10n.t('search.clear_recent'),
                              style: const TextStyle(
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          for (final recent in _recentSearches)
                            InputChip(
                              side: BorderSide.none,
                              shape: const StadiumBorder(),
                              backgroundColor: social.surfaceSubtle,
                              avatar: const Icon(
                                Icons.history_rounded,
                                size: 15,
                              ),
                              label: Text(
                                recent,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                              onPressed: () {
                                _controller.text = recent;
                                _submitSearch();
                              },
                              onDeleted: () =>
                                  unawaited(_removeRecentSearch(recent)),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 16),
              ],
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 2, 4, 10),
                child: Text(
                  l10n.t('discover.trending_tags'),
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              // 热门标签区：窄屏单列、宽屏（>=340px）双列 Bento 卡片布局。
              if (_trendingTags.isEmpty)
                SurfaceCard(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 20,
                  ),
                  child: Center(
                    child: EmptyView(message: l10n.t('right_rail.no_trending')),
                  ),
                )
              else
                LayoutBuilder(
                  builder: (context, constraints) {
                    final columns = constraints.maxWidth >= 340 ? 2 : 1;
                    if (columns == 1) {
                      return Column(
                        children: [
                          for (var i = 0; i < _trendingTags.length; i++) ...[
                            if (i > 0) const SizedBox(height: 10),
                            _TrendingTagBentoCard(
                              rank: i + 1,
                              tag: _trendingTags[i],
                              onTap: () => context.push(
                                '/tags/${Uri.encodeComponent(_trendingTags[i].name)}',
                              ),
                            ),
                          ],
                        ],
                      );
                    }
                    final rows = <Widget>[];
                    for (var i = 0; i < _trendingTags.length; i += 2) {
                      final first = _trendingTags[i];
                      final second = i + 1 < _trendingTags.length
                          ? _trendingTags[i + 1]
                          : null;
                      rows.add(
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Expanded(
                              child: _TrendingTagBentoCard(
                                rank: i + 1,
                                tag: first,
                                onTap: () => context.push(
                                  '/tags/${Uri.encodeComponent(first.name)}',
                                ),
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: second == null
                                  ? const SizedBox.shrink()
                                  : _TrendingTagBentoCard(
                                      rank: i + 2,
                                      tag: second,
                                      onTap: () => context.push(
                                        '/tags/${Uri.encodeComponent(second.name)}',
                                      ),
                                    ),
                            ),
                          ],
                        ),
                      );
                      if (i + 2 < _trendingTags.length) {
                        rows.add(const SizedBox(height: 10));
                      }
                    }
                    return Column(children: rows);
                  },
                ),
            ],
          ));
  }

  /// 构建用户搜索分栏：未登录时引导鉴权，已登录时委托 `UserDiscoveryResults` 展示账号检索结果。
  Widget _userResults(AppLocalizations l10n) {
    final session = ref.watch(authSessionProvider);
    if (session.loading) return const LoadingView();
    if (!session.isAuthenticated) {
      return Center(
        child: TextButton(
          onPressed: () => requireAuthenticatedAction(context, ref),
          child: Text(l10n.t('auth.sign_in_required')),
        ),
      );
    }
    return UserDiscoveryResults(query: _accountQuery);
  }
}

/// 搜索页顶部“帖子 / 用户”分段切换的单个按钮项。
class _SearchTabButton extends StatelessWidget {
  const _SearchTabButton({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  /// 按钮文案。
  final String label;

  /// 是否处于当前选中态。
  final bool selected;

  /// 点击切换回调。
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Semantics(
      button: true,
      selected: selected,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          borderRadius: BorderRadius.circular(AppRadius.pill),
          onTap: onTap,
          child: Center(
            child: Text(
              label,
              maxLines: 1,
              softWrap: false,
              style: theme.textTheme.labelLarge?.copyWith(
                fontSize: 13,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected
                    ? theme.colorScheme.onSurface
                    : theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 热门话题发现网格中的单个 Bento 卡片，前三名以主色柔和徽章突出排名。
class _TrendingTagBentoCard extends StatelessWidget {
  const _TrendingTagBentoCard({
    required this.rank,
    required this.tag,
    required this.onTap,
  });

  /// 从 1 开始的热度排名序号。
  final int rank;

  /// 话题标签实体（包含名称与关联帖子数）。
  final V2TagItem tag;

  /// 点击卡片跳转到该标签详情页的回调。
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final l10n = AppLocalizations.of(context);
    final rankLabel = rank.toString().padLeft(2, '0');
    final count = tag.postsCount;
    return SurfaceCard(
      padding: const EdgeInsets.all(14),
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 8,
                  vertical: 3,
                ),
                decoration: BoxDecoration(
                  color: rank <= 3
                      ? social.primarySoft
                      : social.surfaceSubtle,
                  borderRadius: BorderRadius.circular(AppRadius.pill),
                ),
                child: Text(
                  rankLabel,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: rank <= 3 ? scheme.primary : scheme.onSurfaceVariant,
                    fontWeight: FontWeight.w600,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ),
              const Spacer(),
              Icon(
                Icons.chevron_right_rounded,
                size: 18,
                color: social.inkTertiary,
              ),
            ],
          ),
          const SizedBox(height: 10),
          Text(
            '#${tag.name}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.titleSmall?.copyWith(
              fontWeight: FontWeight.w600,
              fontSize: 15,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            count != null && count > 0
                ? l10n
                      .t('right_rail.posts_count')
                      .replaceFirst('{count}', '$count')
                : '#${tag.name}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.bodySmall?.copyWith(
              color: social.inkTertiary,
              fontSize: 12,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ],
      ),
    );
  }
}
