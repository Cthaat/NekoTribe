// 已加入群组的跨群帖子聚合页，支持按全部/单个群组与帖子类型（全部/置顶/公告）筛选、分页加载及点赞/置顶/删除/举报。
// 当选择“全部群组”时，按各群组维护 `_GroupCursor` 执行多路归并分页，并结合请求修订号与会话/客户端变更监听保障数据一致性。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../posts/presentation/report_dialog.dart';
import '../data/groups_api.dart';
import '../domain/group_models.dart';
import 'group_post_card.dart';

/// 单个群组在跨群多路归并中的分页游标：记录下一页页码（无更多页时为 `null`）与已预取待归并的帖子队列。
typedef _GroupCursor = ({int? nextPage, List<V2GroupPost> pending});

/// 单页加载及每次跨群归并的目标条数。
const _pageSize = 20;

/// 群内帖子全局排序比较器：按 置顶(2) > 公告(1) > 普通(0)、发布时间倒序、`postId` 倒序排列。
int _compareGroupPosts(V2GroupPost a, V2GroupPost b) {
  int rank(V2GroupPost post) =>
      post.isPinned ? 2 : (post.isAnnouncement ? 1 : 0);
  final byRank = rank(b).compareTo(rank(a));
  if (byRank != 0) return byRank;
  final timeA = DateTime.tryParse(a.createdAt);
  final timeB = DateTime.tryParse(b.createdAt);
  // 两者均可解析为 DateTime 时按真实时间比较，否则退化为字符串字典序比较。
  final byTime = timeA != null && timeB != null
      ? timeB.compareTo(timeA)
      : b.createdAt.compareTo(a.createdAt);
  return byTime != 0 ? byTime : b.postId.compareTo(a.postId);
}

/// 已加入群组帖子汇总页面，提供群组/类型双筛选器与增量分页列表。
class GroupPostsScreen extends ConsumerStatefulWidget {
  /// 构造群组帖子汇总页面。
  const GroupPostsScreen({super.key});

  @override
  ConsumerState<GroupPostsScreen> createState() => _GroupPostsScreenState();
}

/// `GroupPostsScreen` 的状态类，负责跨群多路归并分页、并发操作锁定及会话变更失效控制。
class _GroupPostsScreenState extends ConsumerState<GroupPostsScreen> {
  List<V2Group> _groups = [];
  List<V2GroupPost> _posts = [];

  /// “全部群组”模式下的按群分页游标表，键为 `groupId`。
  Map<int, _GroupCursor> _cursors = {};
  String _groupId = 'all';
  String _type = 'all';
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;

  /// 记录正在执行点赞/置顶/删除的帖子复合键，防止对同一帖子并发提交。
  final Set<String> _busyPostKeys = <String>{};
  bool _expired = false;

  /// 递增加载修订号，用于作废筛选切换或刷新前的在途分页/变更回调。
  int _loadRevision = 0;
  late final VoidCallback _stopSession;

  /// 页面仍挂载且当前会话未失效时返回 `true`。
  bool get _active => mounted && !_expired;

  /// 生成跨群唯一的帖子复合键 `groupId:postId`，避免不同群组存在相同 `postId` 时发生冲突。
  String _postKey(V2GroupPost post) => '${post.groupId}:${post.postId}';

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopSession = store.listenSessionChanges(_expire);
    // API 客户端重建（如切换环境或账号）时同样立即使页面失效并清空缓存数据。
    ref.listenManual(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    _load();
  }

  @override
  void dispose() {
    _stopSession();
    super.dispose();
  }

  /// 会话变更时将页面锁定为失效态并清空群组、帖子与归并游标缓存。
  void _expire() {
    if (!_active) return;
    setState(() {
      _expired = true;
      _groups = [];
      _posts = [];
      _cursors = {};
    });
  }

  /// 分页拉取当前用户加入的全部群组并按 `groupId` 去重；附带空页与最大页数护栏防止后端异常导致死循环。
  Future<List<V2Group>?> _readJoinedGroups(
    GroupsApi api,
    bool Function() valid,
  ) async {
    final groups = <int, V2Group>{};
    for (var index = 1; ; index++) {
      final page = await api.myGroups(page: index, size: 100);
      if (!valid()) return null;
      for (final group in page.items) {
        if (group.groupId > 0) groups[group.groupId] = group;
      }
      if (!page.hasNext) return groups.values.toList();
      // 若声称仍有下一页但本页为空或达到上限页码，视为异常分页协议并终止。
      if (page.items.isEmpty || index == 10000) {
        throw const FormatException('Invalid group pagination');
      }
    }
  }

  /// 在“全部群组”模式下执行多路归并，每次按全局排序优先弹出最多 `_pageSize` 条去重帖子。
  /// 当某个群组的本地缓冲队列 `pending` 为空且存在 `nextPage` 时，按需补拉该群下一页并校验群组归属。
  Future<List<V2GroupPost>?> _mergeNext(
    GroupsApi api,
    Map<int, _GroupCursor> cursors,
    String type,
    bool Function() valid,
  ) async {
    final result = <V2GroupPost>[];
    final seen = {..._posts.map(_postKey)};
    while (result.length < _pageSize) {
      V2GroupPost? head;
      for (final id in cursors.keys) {
        var cursor = cursors[id]!;
        final next = cursor.nextPage;
        // 仅在当前群组缓冲耗尽且仍有远端页时拉取一页，避免无谓预取。
        if (cursor.pending.isEmpty && next != null) {
          final page = await api.posts(
            id,
            page: next,
            size: _pageSize,
            type: type,
          );
          if (!valid()) return null;
          // 校验页内每条帖子确实属于当前群组且分页指针正常前进，防范错位数据或死循环。
          if (page.items.any(
                (post) => post.groupId != id || post.postId <= 0,
              ) ||
              (page.hasNext && (page.items.isEmpty || next == 10000))) {
            throw const FormatException('Invalid group post page');
          }
          cursor = (
            nextPage: page.hasNext ? next + 1 : null,
            pending: page.items,
          );
          cursors[id] = cursor;
        }
        if (cursor.pending.isEmpty) continue;
        // 取各群组队首帖子中的最高优先级项作为本轮归并胜出者。
        final candidate = cursor.pending.first;
        if (head == null || _compareGroupPosts(candidate, head) < 0) {
          head = candidate;
        }
      }
      if (head == null) break;
      final cursor = cursors[head.groupId]!;
      cursors[head.groupId] = (
        nextPage: cursor.nextPage,
        pending: cursor.pending.sublist(1),
      );
      if (seen.add(_postKey(head))) result.add(head);
    }
    return result;
  }

  /// 判断所有群组游标中是否仍有未消费的本地缓冲或未拉取的远端页。
  bool _moreAcrossGroups(Map<int, _GroupCursor> cursors) => cursors.values.any(
    (cursor) => cursor.pending.isNotEmpty || cursor.nextPage != null,
  );

  /// 重置分页状态并加载首屏数据：先同步已加入群组清单，再按单群直查或跨群多路归并拉取帖子。
  Future<void> _load() async {
    if (!_active) return;
    final revision = ++_loadRevision;
    bool valid() => _active && revision == _loadRevision;
    final selectedId = int.tryParse(_groupId);
    final type = _type;
    setState(() {
      _loading = true;
      _loadingMore = false;
      _posts = [];
      _cursors = {};
      _error = null;
      _page = 1;
      _hasNext = false;
    });
    try {
      final api = ref.read(groupsApiProvider);
      final groups = await _readJoinedGroups(api, valid);
      if (!valid() || groups == null) return;
      List<V2GroupPost> posts;
      final cursors = <int, _GroupCursor>{};
      var hasNext = false;
      if (selectedId == null) {
        // “全部群组”模式：为每个已加入群组初始化第 1 页游标并归并首屏帖子。
        for (final group in groups) {
          cursors[group.groupId] = (nextPage: 1, pending: const []);
        }
        final merged = await _mergeNext(api, cursors, type, valid);
        if (merged == null) return;
        posts = merged;
        hasNext = _moreAcrossGroups(cursors);
      } else if (!groups.any((group) => group.groupId == selectedId)) {
        // 选中的群组已不在当前已加入列表中（例如被移出或退群），直接视为空列表。
        posts = [];
      } else {
        final page = await api.posts(
          selectedId,
          page: 1,
          size: _pageSize,
          type: type,
        );
        posts = page.items;
        hasNext = page.hasNext;
      }
      if (!valid()) return;
      setState(() {
        _groups = groups;
        _cursors = cursors;
        _posts = _filterPosts(posts);
        _page = 1;
        _hasNext = hasNext;
        _loading = false;
        _loadingMore = false;
      });
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  /// 加载下一页帖子并在失败时保留已有列表，仅通过 SnackBar 提示错误。
  Future<void> _loadMore() async {
    if (!_active) return;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    final selectedId = int.tryParse(_groupId);
    if (_loadingMore || !_hasNext || _loading) return;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final api = ref.read(groupsApiProvider);
      // 复制游标浅副本用于本次翻页，确保请求失败或过期时不会污染当前 `_cursors` 状态。
      final cursors = {..._cursors};
      final List<V2GroupPost> items;
      final bool hasNext;
      if (selectedId == null) {
        final merged = await _mergeNext(api, cursors, _type, valid);
        if (merged == null) return;
        items = merged;
        hasNext = _moreAcrossGroups(cursors);
      } else {
        final page = await api.posts(
          selectedId,
          page: next,
          size: _pageSize,
          type: _type,
        );
        items = page.items;
        hasNext = page.hasNext;
      }
      if (!valid()) return;
      setState(() {
        _cursors = cursors;
        // 合并新旧帖子时按复合键去重并用新快照覆盖旧条目，随后再执行一次本地类型兜底过滤。
        _posts = _filterPosts(
          {
            for (final post in [..._posts, ...items]) _postKey(post): post,
          }.values.toList(),
        );
        _page = next;
        _hasNext = hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!valid()) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 根据当前选中的 `_type` 做前端二次过滤，确保置顶/公告视图在局部更新后仍保持严格一致。
  List<V2GroupPost> _filterPosts(List<V2GroupPost> posts) {
    return switch (_type) {
      'pinned' => posts.where((p) => p.isPinned).toList(),
      'announcement' => posts.where((p) => p.isAnnouncement).toList(),
      _ => posts,
    };
  }

  /// 按 `groupId` 在当前已加入群组列表中查找对应群组元数据，供卡片展示名称与发帖权限。
  V2Group? _groupFor(int groupId) {
    for (final group in _groups) {
      if (group.groupId == groupId) return group;
    }
    return null;
  }

  /// 切换指定帖子的点赞态，并以服务端回执的点赞状态和总数原地更新卡片。
  Future<void> _toggleLike(V2GroupPost post) => _updatePost(post, () async {
    final state = await ref
        .read(groupsApiProvider)
        .setGroupPostLikeStatus(
          groupId: post.groupId,
          postId: post.postId,
          liked: !post.isLikedByMe,
        );
    return (V2GroupPost current) =>
        current.copyWith(isLikedByMe: state.liked, likesCount: state.count);
  });

  /// 切换帖子置顶状态；因置顶变化会影响跨群全局排序，成功后触发整页重载。
  Future<void> _togglePin(V2GroupPost post) => _updatePost(post, () async {
    await ref
        .read(groupsApiProvider)
        .setGroupPostPinStatus(
          groupId: post.groupId,
          postId: post.postId,
          isPinned: !post.isPinned,
        );
    return null;
  }, reload: true);

  /// 帖子变更通用执行器：统一处理登录鉴权检查、单帖并发锁、修订号防竞态、404 自动剔除与整页重载。
  Future<void> _updatePost(
    V2GroupPost post,
    Future<V2GroupPost Function(V2GroupPost)?> Function() mutate, {
    bool reload = false,
  }) async {
    if (!_active || !requireAuthenticatedAction(context, ref)) return;
    final key = _postKey(post);
    if (_busyPostKeys.contains(key)) return;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _busyPostKeys.add(key));
    try {
      final update = await mutate();
      if (!valid()) return;
      if (reload) {
        await _load();
        return;
      }
      setState(() {
        _posts = _filterPosts([
          for (final current in _posts)
            if (_postKey(current) != key)
              current
            else if (update != null)
              update(current),
        ]);
      });
    } catch (error) {
      if (!valid()) return;
      // 目标帖子在服务端已被删除（404）时，立即从本地列表中移除该过期条目。
      if (error is ApiException && error.isNotFound) {
        setState(
          () => _posts = _posts
              .where((current) => _postKey(current) != key)
              .toList(),
        );
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      if (_active) setState(() => _busyPostKeys.remove(key));
    }
  }

  /// 删除指定群内帖子并重载列表以保持分页游标与总数一致。
  Future<void> _deletePost(V2GroupPost post) async {
    await _updatePost(post, () async {
      await ref
          .read(groupsApiProvider)
          .deleteGroupPost(groupId: post.groupId, postId: post.postId);
      return null;
    }, reload: true);
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    if (_expired) {
      return Scaffold(
        appBar: AppBar(title: Text(l10n.t('group.posts_title'))),
        body: Center(child: Text(l10n.t('visibility.sessionChanged'))),
      );
    }
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('group.posts_title'))),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: Column(
            children: [
              _Filters(
                groups: _groups,
                groupId: _groupId,
                type: _type,
                onGroupChanged: (value) {
                  setState(() => _groupId = value);
                  _load();
                },
                onTypeChanged: (value) {
                  setState(() => _type = value);
                  _load();
                },
              ),
              Divider(height: 1, color: theme.dividerColor),
              Expanded(
                child: _loading
                    ? const LoadingView()
                    : _error != null
                    ? ErrorView(error: _error!, onRetry: _load)
                    : _posts.isEmpty && !_hasNext
                    ? EmptyView(message: l10n.t('group.no_posts'))
                    : RefreshIndicator(
                        onRefresh: _load,
                        child: ListView.separated(
                          physics: const AlwaysScrollableScrollPhysics(),
                          itemCount: _posts.length + (_hasNext ? 1 : 0),
                          separatorBuilder: (_, _) =>
                              Divider(height: 1, color: theme.dividerColor),
                          itemBuilder: (_, i) {
                            if (i >= _posts.length) {
                              return Padding(
                                padding: const EdgeInsets.symmetric(
                                  vertical: 16,
                                ),
                                child: Center(
                                  child: _loadingMore
                                      ? const CircularProgressIndicator()
                                      : OutlinedButton(
                                          onPressed: _loadMore,
                                          child: Text(
                                            l10n.t('group.posts_load_more'),
                                          ),
                                        ),
                                ),
                              );
                            }
                            final post = _posts[i];
                            final pending = _busyPostKeys.contains(
                              _postKey(post),
                            );
                            final group = _groupFor(post.groupId);
                            return GroupPostCard(
                              post: post,
                              groupName: group?.name,
                              canWrite: group?.canWritePosts ?? false,
                              onTap: () {
                                if (group == null) return;
                                context.push(
                                  '/groups/${group.slug}/posts/${post.postId}',
                                );
                              },
                              onLike: pending ? null : () => _toggleLike(post),
                              onPin: pending ? null : () => _togglePin(post),
                              onDelete: pending
                                  ? null
                                  : () => _deletePost(post),
                              onReport: () => showReportDialog(
                                context,
                                ref,
                                targetType: 'group_post',
                                targetId: post.postId,
                              ),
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

/// 顶部双列筛选栏：左侧切换全部/指定已加入群组，右侧切换帖子类型（全部/置顶/公告）。
class _Filters extends StatelessWidget {
  const _Filters({
    required this.groups,
    required this.groupId,
    required this.type,
    required this.onGroupChanged,
    required this.onTypeChanged,
  });

  final List<V2Group> groups;
  final String groupId;
  final String type;
  final ValueChanged<String> onGroupChanged;
  final ValueChanged<String> onTypeChanged;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
      child: Row(
        children: [
          Expanded(
            child: DropdownButtonFormField<String>(
              // Controlled by parent rebuild after filter changes.
              // ignore: deprecated_member_use
              value: groupId,
              decoration: InputDecoration(
                labelText: l10n.t('group.group'),
                isDense: true,
              ),
              items: [
                DropdownMenuItem(
                  value: 'all',
                  child: Text(l10n.t('group.filter_all_groups')),
                ),
                for (final group in groups)
                  DropdownMenuItem(
                    value: '${group.groupId}',
                    child: Text(group.name, overflow: TextOverflow.ellipsis),
                  ),
              ],
              onChanged: (value) {
                if (value != null) onGroupChanged(value);
              },
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: DropdownButtonFormField<String>(
              // Controlled by parent rebuild after filter changes.
              // ignore: deprecated_member_use
              value: type,
              decoration: InputDecoration(
                labelText: l10n.t('common.details'),
                isDense: true,
              ),
              items: [
                DropdownMenuItem(
                  value: 'all',
                  child: Text(l10n.t('group.type_all')),
                ),
                DropdownMenuItem(
                  value: 'pinned',
                  child: Text(l10n.t('group.type_pinned')),
                ),
                DropdownMenuItem(
                  value: 'announcement',
                  child: Text(l10n.t('group.type_announcement')),
                ),
              ],
              onChanged: (value) {
                if (value != null) onTypeChanged(value);
              },
            ),
          ),
        ],
      ),
    );
  }
}
