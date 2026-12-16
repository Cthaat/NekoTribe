// 独立的用户帖子列表页面（用于“我的帖子”等按用户查看全部发帖的入口）。
// 负责分页加载目标用户的帖子流、与 `profilePinnedPostProvider` 同步置顶帖展示及置顶/删除/更新操作，
// 并通过 `_scope` 与会话变更监听隔离切号、切换用户或服务端点重置导致的异步竞态。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../posts/domain/post_models.dart';
import '../../posts/presentation/post_card.dart';
import '../../posts/presentation/report_dialog.dart';
import 'profile_pinned_post.dart';

/// 指定 `userId` 的完整发帖列表页面，支持下拉刷新、滚动触底分页与置顶帖同步。
class UserPostsScreen extends ConsumerStatefulWidget {
  const UserPostsScreen({super.key, required this.userId});

  final int userId;

  @override
  ConsumerState<UserPostsScreen> createState() => _UserPostsScreenState();
}

/// `UserPostsScreen` 状态机，维护帖子分页列表与 `_scope` 异步隔离令牌。
class _UserPostsScreenState extends ConsumerState<UserPostsScreen> {
  List<V2Post> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  // 单调递增作用域版本，每次重置或重新拉取时自增，用于过滤过期异步回调
  int _scope = 0;
  late final VoidCallback _stopSession;
  Object? _error;

  @override
  void initState() {
    super.initState();
    // 监听会话变更与帖子 API 重建（如切换端点），及时清空并重新拉取
    _stopSession = ref.read(tokenStoreProvider).listenSessionChanges(_reset);
    ref.listenManual(postsApiProvider, (_, _) => _reset());
    _load();
  }

  /// 目标用户切换时重置全部帖子状态，避免展示上一位用户的帖子。
  @override
  void didUpdateWidget(covariant UserPostsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.userId != oldWidget.userId) _reset();
  }

  @override
  void dispose() {
    _stopSession();
    super.dispose();
  }

  /// 校验指定 `scope` 是否仍匹配当前挂载页面且会话未处于切换过渡期。
  bool _current(int scope) =>
      mounted && _scope == scope && !ref.read(tokenStoreProvider).isSessionChanging;

  /// 递增 `_scope` 并清空本地列表与分页状态后触发首屏重拉。
  void _reset() {
    if (!mounted) return;
    setState(() {
      _scope++;
      _items = [];
      _error = null;
      _loading = true;
      _hasNext = false;
      _loadingMore = false;
    });
    _load();
  }

  /// 下拉刷新：同时失效置顶帖 Provider 缓存并重新加载第 1 页帖子。
  Future<void> _refresh() {
    ref.invalidate(profilePinnedPostProvider(widget.userId));
    return _load();
  }

  /// 拉取目标用户的第 1 页帖子，自动递增 `_scope` 使先前的在途请求失效。
  Future<void> _load() async {
    final scope = ++_scope;
    if (!_current(scope)) return;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final page = await ref
          .read(postsApiProvider)
          .getUserPostsById(widget.userId, page: 1, size: 20);
      if (!_current(scope)) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
      });
    } catch (e) {
      if (!_current(scope)) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 滚动触底时加载下一页帖子，通过 `appendProfilePosts` 去重合并并保留已有列表。
  Future<void> _loadMore() async {
    if (_loadingMore || !_hasNext || _loading) return;
    final scope = _scope;
    if (!_current(scope)) return;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(postsApiProvider)
          .getUserPostsById(widget.userId, page: next, size: 20);
      if (!_current(scope)) return;
      setState(() {
        _items = appendProfilePosts(_items, page.items);
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!_current(scope)) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scope = _scope;
    final signedIn = ref.watch(authSessionProvider).isAuthenticated;
    final showPin = signedIn && _current(scope);
    final pinProvider = profilePinnedPostProvider(widget.userId);
    final pin = showPin ? ref.watch(pinProvider) : null;
    final controller = showPin ? ref.read(pinProvider.notifier) : null;
    final visible = profilePostsWithPin(_items, pin?.post);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('profile.posts'))),
      body: _loading
          ? const LoadingView()
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : visible.isEmpty && !_hasNext
          ? EmptyView(message: l10n.t('feed.empty'))
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: RefreshIndicator(
                  onRefresh: _refresh,
                  child: NotificationListener<ScrollNotification>(
                    onNotification: (n) {
                      // 距底部不足 200px 时预加载下一页，实现无感无限滚动
                      if (n.metrics.pixels >= n.metrics.maxScrollExtent - 200) {
                        _loadMore();
                      }
                      return false;
                    },
                    child: ListView.builder(
                      physics: const AlwaysScrollableScrollPhysics(),
                      itemCount: visible.length + (_hasNext ? 1 : 0),
                      // 配合 `ValueKey(post.postId)` 精确定位复用项，避免置顶重排或删帖时卡片错位
                      findChildIndexCallback: (key) {
                        if (key is! ValueKey<int>) return null;
                        final index = visible.indexWhere((post) => post.postId == key.value);
                        return index < 0 ? null : index;
                      },
                      itemBuilder: (context, i) {
                        if (i == visible.length) {
                          return const Padding(
                            padding: EdgeInsets.all(24),
                            child: Center(child: CircularProgressIndicator()),
                          );
                        }
                        final post = visible[i];
                        return Column(
                          key: ValueKey(post.postId),
                          children: [
                            PostCard(
                              post: post,
                              profilePinned: pin?.post?.postId == post.postId,
                              // 仅在置顶状态就绪空闲、帖子归属该用户且当前浏览者具本人或可删权限时开放置顶操作
                              onChangeProfilePin: pin?.ready == true &&
                                      pin?.busy == false &&
                                      post.author.userId == widget.userId &&
                                      (post.author.relationship.isSelf ||
                                          post.viewerState.canDelete) &&
                                      controller != null
                                  ? (pinned) {
                                      if (_current(scope)) {
                                        changeProfilePin(
                                          context,
                                          controller,
                                          post,
                                          pinned: pinned,
                                        );
                                      }
                                    }
                                  : null,
                              onDeleted: () {
                                if (!_current(scope)) return;
                                controller?.remove(post.postId);
                                setState(() {
                                  _items = _items
                                      .where((item) => item.postId != post.postId)
                                      .toList();
                                });
                              },
                              onChanged: (updated) {
                                if (!_current(scope)) return;
                                controller?.update(updated);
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
                            if (i < visible.length - 1 || _hasNext)
                              Divider(height: 1, color: theme.dividerColor),
                          ],
                        );
                      },
                    ),
                  ),
                ),
              ),
            ),
    );
  }
}
