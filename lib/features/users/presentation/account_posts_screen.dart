// 账号维度帖子列表页，复用承接「我的帖子」「我的点赞」「我的收藏」三种视图。
// 依据 `AccountPostsKind` 路由到 `postsApiProvider` 或 B21 收藏夹接口拉取分页数据，
// 监听 `tokenStoreProvider` 会话变更与依赖重建以阻断跨账号回写，并支持搜索、可见性过滤、
// 排序切换、B21 收藏夹归类及作者单帖数据分析跳转。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../posts/data/b21_bookmarks_revisions_api.dart';
import '../../posts/domain/post_models.dart';
import '../../posts/presentation/b21_bookmark_collections_bar.dart';
import '../../posts/presentation/post_card.dart';
import '../../posts/presentation/report_dialog.dart';
import '../../../core/network/api_response.dart';
import 'account_data_analytics_screen.dart';

/// 账号帖子列表页的业务视图类型（本人发布、点赞记录、收藏列表）。
enum AccountPostsKind { posts, likes, bookmarks }

/// 帖子或点赞列表的排序方式；枚举 `name` 直接作为服务端 `sort` 查询参数。
enum _PostSort { newest, oldest, popular }

/// 「我的帖子」前端可见性筛选枚举；除 `all` 外，枚举 `name` 与 `V2Post.visibility` 对齐。
enum _PostVisibilityFilter { all, public, followers, mentioned, private }

/// 账号维度帖子、点赞与收藏列表页。
///
/// 通过 `kind` 切换数据源与顶部工具栏能力；`b21EnabledOverride` 用于在测试中覆盖
/// 全局 B21 收藏夹特性开关。
class AccountPostsScreen extends ConsumerStatefulWidget {
  const AccountPostsScreen({
    super.key,
    required this.kind,
    this.b21EnabledOverride,
  });

  /// 当前展示的账号内容类型。
  final AccountPostsKind kind;

  /// 可选的 B21 收藏夹开关覆盖值，为空时回退至全局配置 `b21BookmarksRevisionsEnabled`。
  final bool? b21EnabledOverride;

  @override
  ConsumerState<AccountPostsScreen> createState() => _AccountPostsScreenState();
}

/// `AccountPostsScreen` 的状态管理，维护分页游标、防竞态请求序号与筛选条件。
class _AccountPostsScreenState extends ConsumerState<AccountPostsScreen> {
  List<V2Post> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  // 递增请求序号：用于丢弃过期异步响应及会话失效后的回调写回。
  int _request = 0;
  bool _expired = false;
  _PostSort _sort = _PostSort.newest;
  _PostVisibilityFilter _visibility = _PostVisibilityFilter.all;
  final _search = TextEditingController();
  String _query = '';
  late final VoidCallback _stopSessionListener;
  Object? _error;
  B21BookmarkFilter _collectionFilter = const B21BookmarkFilter.all();
  // 收藏夹栏刷新版本号，递增后通过 `ValueKey` 触发收藏夹计数重建。
  int _collectionsRevision = 0;

  /// 解析当前实例是否启用 B21 收藏夹功能。
  bool get _b21Enabled =>
      widget.b21EnabledOverride ?? b21BookmarksRevisionsEnabled;

  /// 按当前 `AccountPostsKind` 返回对应的 AppBar 标题文案。
  String _title(AppLocalizations l10n) {
    switch (widget.kind) {
      case AccountPostsKind.likes:
        return l10n.t('settings.account.liked_posts');
      case AccountPostsKind.bookmarks:
        return l10n.t('settings.account.bookmarks');
      case AccountPostsKind.posts:
        return l10n.t('settings.account.my_posts');
    }
  }

  /// 按视图类型拉取指定页码的数据。
  ///
  /// 收藏模式在启用 B21 且选中具体收藏夹/未分类过滤时改走 `b21BookmarksRevisionsApiProvider`，
  /// 其余情况统一调用基础 `postsApiProvider`。
  Future<PagedResult<V2Post>> _fetchPage(int page) {
    final api = ref.read(postsApiProvider);
    return switch (widget.kind) {
      AccountPostsKind.likes => api.getMyLikes(
        page: page,
        size: 20,
        sort: _sort.name,
      ),
      AccountPostsKind.bookmarks => (_b21Enabled && !_collectionFilter.isAll)
          ? ref.read(b21BookmarksRevisionsApiProvider).getMyBookmarks(
                page: page,
                size: 20,
                filter: _collectionFilter,
              )
          : api.getMyBookmarks(page: page, size: 20),
      AccountPostsKind.posts => api.getMyPosts(
        page: page,
        size: 20,
        sort: _sort.name,
        query: _query,
      ),
    };
  }

  @override
  void initState() {
    super.initState();
    final session = ref.read(tokenStoreProvider);
    // 若页面打开时正处于登出或切号过渡期，直接标记过期避免发出无效请求。
    _expired = session.isSessionChanging;
    _stopSessionListener = session.listenSessionChanges(_expire);
    _load();
  }

  @override
  void dispose() {
    _stopSessionListener();
    _search.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(covariant AccountPostsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 同实例切换展示类型时重置所有排序、过滤与搜索状态，避免残留上一视图条件。
    if (oldWidget.kind != widget.kind) {
      _sort = _PostSort.newest;
      _visibility = _PostVisibilityFilter.all;
      _collectionFilter = const B21BookmarkFilter.all();
      _query = '';
      _search.clear();
      _load();
    }
  }

  /// 标记当前页面已因会话或 API 依赖变化而失效，并作废所有在途请求。
  void _expire() {
    if (!mounted || _expired) return;
    _request++;
    setState(() {
      _expired = true;
      _items = [];
    });
  }

  /// 提交「我的帖子」搜索关键词，规范化去空白且仅在变化时触发重载。
  void _applySearch(String text) {
    if (_expired || widget.kind != AccountPostsKind.posts) return;
    final next = text.trim();
    if (_query == next) return;
    _query = next;
    _load();
  }

  /// 跳转发帖页并在发布成功后刷新「我的帖子」列表。
  Future<void> _publish() async {
    if (_expired) return;
    final post = await context.push<V2Post>('/meow');
    if (!mounted || _expired || widget.kind != AccountPostsKind.posts) return;
    if (post != null && post.postId > 0) await _load();
  }

  /// 打开单帖数据分析页；仅对作者具备删除权限的帖子开放。
  void _openStats(V2Post post) {
    if (_expired || !post.viewerState.canDelete) return;
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => AccountDataAnalyticsScreen(selectedPost: post),
      ),
    );
  }

  /// 重置分页并拉取第一页列表；通过递增 `_request` 屏蔽过期请求响应。
  Future<void> _load() async {
    if (_expired) return;
    final request = ++_request;
    setState(() {
      _items = [];
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final page = await _fetchPage(1);
      // 丢弃已被新请求覆盖或页面已销毁时的旧结果。
      if (!mounted || request != _request) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
      });
    } catch (e) {
      if (!mounted || request != _request) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 追加加载下一页数据，按 `postId` 去重以避免翻页期间内容变动产生重复项。
  Future<void> _loadMore() async {
    if (_expired || _loadingMore || !_hasNext || _loading) return;
    final request = _request;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await _fetchPage(next);
      if (!mounted || request != _request) return;
      setState(() {
        // 以 `postId` 为键合并新旧列表，保持顺序的同时消除跨页重叠条目。
        _items = {
          for (final item in [..._items, ...page.items]) item.postId: item,
        }.values.toList();
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted || request != _request) return;
      setState(() => _loadingMore = false);
      // 分页失败仅提示错误，保留已渲染的历史帖子不覆盖主视图。
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    // API Provider 重建（如切换端点或登录态变更）时立即令当前视图失效。
    ref.listen(postsApiProvider, (before, after) {
      if (!identical(before, after)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final request = _request;
    // 可见性筛选作用于当前已加载条目，减少切换过滤时的额外网络请求。
    final visible = _visibility == _PostVisibilityFilter.all
        ? _items
        : _items.where((post) => post.visibility == _visibility.name).toList();
    final emptyMessage = l10n.t(
      _visibility == _PostVisibilityFilter.all
          ? 'feed.empty'
          : 'account.posts.visibility_empty',
    );
    final hasEmptyRow = visible.isEmpty;
    return Scaffold(
      appBar: AppBar(
        title: Text(_title(l10n)),
        bottom: !_expired && widget.kind == AccountPostsKind.posts
            ? PreferredSize(
                preferredSize: const Size.fromHeight(62),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                  child: TextField(
                    controller: _search,
                    textInputAction: TextInputAction.search,
                    onSubmitted: _applySearch,
                    decoration: InputDecoration(
                      isDense: true,
                      labelText: l10n.t('account.posts.search'),
                      prefixIcon: IconButton(
                        tooltip: l10n.t('account.posts.search'),
                        icon: const Icon(Icons.search),
                        onPressed: () => _applySearch(_search.text),
                      ),
                      suffixIcon: IconButton(
                        tooltip: l10n.t('account.posts.clear_search'),
                        icon: const Icon(Icons.clear),
                        onPressed: () {
                          _search.clear();
                          _applySearch('');
                        },
                      ),
                    ),
                  ),
                ),
              )
            : null,
        actions: [
          if (!_expired && widget.kind == AccountPostsKind.posts)
            IconButton(
              tooltip: l10n.t('account.posts.publish'),
              icon: const Icon(Icons.add),
              onPressed: _publish,
            ),
          if (!_expired && widget.kind == AccountPostsKind.posts)
            PopupMenuButton<_PostVisibilityFilter>(
              tooltip: l10n.t('account.posts.visibility_filter'),
              icon: Badge(
                isLabelVisible: _visibility != _PostVisibilityFilter.all,
                child: const Icon(Icons.filter_list),
              ),
              onSelected: (filter) {
                if (!_expired && widget.kind == AccountPostsKind.posts) {
                  setState(() => _visibility = filter);
                }
              },
              itemBuilder: (_) => [
                for (final filter in _PostVisibilityFilter.values)
                  CheckedPopupMenuItem(
                    value: filter,
                    checked: _visibility == filter,
                    child: Text(
                      l10n.t(switch (filter) {
                        _PostVisibilityFilter.all =>
                          'account.posts.visibility_all',
                        _PostVisibilityFilter.public => 'common.public',
                        _PostVisibilityFilter.followers =>
                          'common.followers_only',
                        _PostVisibilityFilter.mentioned =>
                          'common.mentioned_only',
                        _PostVisibilityFilter.private => 'common.private',
                      }),
                    ),
                  ),
              ],
            ),
          if (!_expired && widget.kind != AccountPostsKind.bookmarks)
            PopupMenuButton<_PostSort>(
              tooltip: l10n.t(
                widget.kind == AccountPostsKind.likes
                    ? 'account.likes.sort'
                    : 'account.posts.sort',
              ),
              icon: const Icon(Icons.sort),
              onSelected: (sort) {
                if (_expired || sort == _sort) return;
                _sort = sort;
                _load();
              },
              itemBuilder: (_) => [
                for (final sort in _PostSort.values)
                  CheckedPopupMenuItem(
                    value: sort,
                    checked: _sort == sort,
                    child: Text(
                      l10n.t(
                        widget.kind == AccountPostsKind.likes
                            ? 'account.likes.sort.${sort.name}'
                            : 'account.posts.sort.${sort.name}',
                      ),
                    ),
                  ),
              ],
            ),
        ],
      ),
      body: _expired
          ? EmptyView(message: l10n.t('visibility.sessionChanged'))
          : _loading
          ? const LoadingView()
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: Column(
                  children: [
                    if (widget.kind == AccountPostsKind.bookmarks && _b21Enabled)
                      B21BookmarkCollectionsBar(
                        key: ValueKey(_collectionsRevision),
                        selectedFilter: _collectionFilter,
                        onFilterChanged: (nextFilter) {
                          if (_collectionFilter == nextFilter) return;
                          setState(() => _collectionFilter = nextFilter);
                          _load();
                        },
                      ),
                    Expanded(
                      child: RefreshIndicator(
                        onRefresh: _load,
                        child: ListView.builder(
                          physics: const AlwaysScrollableScrollPhysics(),
                          itemCount:
                              visible.length +
                              (hasEmptyRow ? 1 : 0) +
                              (_hasNext ? 1 : 0),
                          itemBuilder: (context, i) {
                            if (hasEmptyRow && i == 0) {
                              return Padding(
                                padding: const EdgeInsets.all(24),
                                child: Center(child: Text(emptyMessage)),
                              );
                            }
                            if (i >= visible.length) {
                              return Padding(
                                padding: const EdgeInsets.all(16),
                                child: Center(
                                  child: _loadingMore
                                      ? const CircularProgressIndicator()
                                      : OutlinedButton(
                                          onPressed: _loadMore,
                                          child: Text(
                                            l10n.t('account.posts.more'),
                                          ),
                                        ),
                                ),
                              );
                            }
                            final post = visible[i];
                            return Column(
                              key: ValueKey(post.postId),
                              children: [
                                PostCard(
                                  post: post,
                                  onEdited: (_) {
                                    if (mounted && request == _request) _load();
                                  },
                                  onDeleted: () {
                                    if (mounted && request == _request) _load();
                                  },
                                  onBookmarkChanged: (saved) {
                                    // 在收藏列表内取消收藏后，同步刷新收藏夹栏统计与帖子列表。
                                    if (mounted &&
                                        request == _request &&
                                        !saved &&
                                        widget.kind ==
                                            AccountPostsKind.bookmarks) {
                                      setState(() => _collectionsRevision++);
                                      _load();
                                    }
                                  },
                                  onChanged: (updated) {
                                    if (!mounted || request != _request) return;
                                    // 在点赞列表内取消点赞时重新拉取以移除该条目，其他交互就地更新。
                                    if (widget.kind == AccountPostsKind.likes &&
                                        !updated.viewerState.isLiked) {
                                      _load();
                                      return;
                                    }
                                    final index = _items.indexWhere(
                                      (item) => item.postId == updated.postId,
                                    );
                                    if (index >= 0) {
                                      setState(() => _items[index] = updated);
                                    }
                                  },
                                  onReport: () => showReportDialog(
                                    context,
                                    ref,
                                    targetType: 'post',
                                    targetId: post.postId,
                                  ),
                                ),
                                if (widget.kind == AccountPostsKind.bookmarks &&
                                    _b21Enabled)
                                  Align(
                                    alignment: AlignmentDirectional.centerEnd,
                                    child: TextButton.icon(
                                      key: Key(
                                        'b21-post-collections-${post.postId}',
                                      ),
                                      onPressed: () async {
                                        await showB21CollectionPickerSheet(
                                          context: context,
                                          postId: post.postId,
                                        );
                                        if (!mounted || request != _request) {
                                          return;
                                        }
                                        setState(() => _collectionsRevision++);
                                        _load();
                                      },
                                      icon: const Icon(
                                        Icons.create_new_folder_outlined,
                                        size: 16,
                                      ),
                                      label: Text(
                                        l10n.t(
                                          'b21.collections.picker_button',
                                        ),
                                      ),
                                    ),
                                  ),
                                if (widget.kind == AccountPostsKind.posts &&
                                    post.viewerState.canDelete)
                                  Align(
                                    alignment: AlignmentDirectional.centerEnd,
                                    child: TextButton.icon(
                                      onPressed: () => _openStats(post),
                                      icon: const Icon(Icons.query_stats),
                                      label: Text(
                                        l10n.t('account.posts.post_stats'),
                                      ),
                                    ),
                                  ),
                                if (i < visible.length - 1 || _hasNext)
                                  Divider(height: 1, color: theme.dividerColor),
                              ],
                            );
                          },
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}
