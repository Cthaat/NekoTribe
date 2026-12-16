// 用户主页置顶帖的状态管理与列表拼装工具。
// 负责按用户维度拉取、设置、取消置顶帖，并在会话切换或服务端点变更时自动取消在途请求、丢弃过期结果。
// 供 `ProfileScreen` 与 `UserPostsScreen` 共用，同时提供置顶帖置顶排序与分页去重合并的纯函数。

import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/token_store.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/status_views.dart';
import '../../posts/domain/post_models.dart';
import '../data/users_api.dart';

/// 个人主页置顶帖状态快照：包含当前置顶帖、是否已完成首次加载、以及是否正在执行置顶变更。
typedef ProfilePinState = ({V2Post? post, bool ready, bool busy});

/// 按目标 `userId` 维护置顶帖控制器的自动销毁家族 Provider。
/// 监听 `TokenStore` 会话变化并在变更时自失效，避免跨账号复用置顶状态。
final profilePinnedPostProvider = StateNotifierProvider.autoDispose
    .family<ProfilePinController, ProfilePinState, int>((ref, userId) {
      final api = ref.watch(usersApiProvider);
      final store = ref.watch(tokenStoreProvider);
      final signedIn = ref.watch(
        authSessionProvider.select((value) => value.isAuthenticated),
      );
      // 订阅会话变更，登出或切号时重建控制器并取消旧请求
      final stop = store.listenSessionChanges(ref.invalidateSelf);
      ref.onDispose(stop);
      return ProfilePinController(api, store, userId, signedIn);
    });

/// 单个用户主页置顶帖的状态控制器。
/// 通过记录构造时的会话版本与端点版本，确保所有异步回调只在上下文仍然有效时写入状态。
class ProfilePinController extends StateNotifier<ProfilePinState> {
  ProfilePinController(this._api, this._store, this._profileId, this._signedIn)
    : _revision = _store.revision,
      _endpoint = _store.endpointRevision,
      super((post: null, ready: false, busy: false)) {
    // 构造后立即异步拉取置顶帖，不阻塞 Provider 创建
    unawaited(_read());
  }

  final UsersApi _api;
  final TokenStore _store;
  final int _profileId;
  final bool _signedIn;
  final int _revision;
  final int _endpoint;
  // 记录当前生命周期内已删除的帖子 ID，防止并发拉取或置顶请求把已删帖重新写回状态
  final _deleted = <int>{};
  // 单飞请求取消令牌，防止并发读写置顶状态产生竞态
  CancelToken? _request;

  /// 判断控制器是否仍处于挂载状态且归属于构造时的登录会话与服务端点。
  bool get isCurrent =>
      mounted &&
      _signedIn &&
      !_store.isSessionChanging &&
      _store.revision == _revision &&
      _store.endpointRevision == _endpoint;

  /// 销毁时主动取消在途网络请求，释放资源。
  @override
  void dispose() {
    _request?.cancel();
    super.dispose();
  }

  /// 拉取目标用户的当前置顶帖；失败时静默降级以保证普通时间线正常展示。
  Future<void> _read() async {
    if (!isCurrent || _profileId < 1) return;
    final token = _request = CancelToken();
    try {
      final post = await _api.getPinnedPost(_profileId, cancelToken: token);
      if (!isCurrent) return;
      // 若帖子在请求期间已被本地删除，则视为空置顶
      state = (
        post: _deleted.contains(post?.postId) ? null : post,
        ready: true,
        busy: false,
      );
    } catch (_) {
      // The ordinary profile timeline can load without a pin.
      // 置顶接口异常不应阻断普通个人主页帖子流的展示
    } finally {
      // 仅当令牌仍指向本次请求时才清空，避免覆盖后续新请求
      if (isCurrent && identical(_request, token)) _request = null;
    }
  }

  /// 设置或取消指定帖子的主页置顶状态。
  /// 仅允许在首次加载完成、无并发请求、作者与主页一致且帖子未被删除时执行。
  Future<void> setPinned(V2Post post, {required bool pinned}) async {
    if (!isCurrent ||
        !state.ready ||
        _request != null ||
        post.author.userId != _profileId ||
        _deleted.contains(post.postId)) {
      return;
    }
    final current = state.post;
    final alreadyPinned = current?.postId == post.postId;
    // 目标状态与当前一致时直接短路，避免冗余请求
    if (alreadyPinned == pinned) return;
    final token = _request = CancelToken();
    state = (post: current, ready: true, busy: true);
    try {
      if (pinned) {
        await _api.setPinnedPost(post.postId, cancelToken: token);
      } else {
        await _api.clearPinnedPost(cancelToken: token);
      }
      if (isCurrent) {
        // 再次检查 `_deleted`，防止置顶请求耗时期间帖子被删除
        state = (
          post: pinned && !_deleted.contains(post.postId) ? post : null,
          ready: true,
          busy: false,
        );
      }
    } finally {
      // 请求异常或完成时统一复位令牌与 `busy` 标志，防止界面按钮永久禁用
      if (isCurrent && identical(_request, token)) {
        _request = null;
        if (state.busy) state = (post: state.post, ready: true, busy: false);
      }
    }
  }

  /// 同步帖子局部变更（如点赞、收藏数更新）到当前已置顶的帖子快照。
  void update(V2Post post) {
    if (isCurrent && state.post?.postId == post.postId) {
      state = (post: post, ready: state.ready, busy: state.busy);
    }
  }

  /// 记录帖子已被删除，若其恰好为当前置顶帖则立即从状态中清除。
  void remove(int postId) {
    if (!isCurrent) return;
    _deleted.add(postId);
    if (state.post?.postId == postId) {
      state = (post: null, ready: state.ready, busy: state.busy);
    }
  }
}

/// 将置顶帖提升到列表首位，并从后续普通帖子流中去重移除同一 `postId`。
List<V2Post> profilePostsWithPin(List<V2Post> posts, V2Post? pinned) {
  if (pinned == null) return posts;
  return [pinned, ...posts.where((post) => post.postId != pinned.postId)];
}

/// 将下一页帖子追加到已有列表末尾，按 `postId` 去重以避免分页漂移导致重复卡片。
List<V2Post> appendProfilePosts(List<V2Post> posts, List<V2Post> page) {
  final seen = posts.map((post) => post.postId).toSet();
  return [...posts, ...page.where((post) => seen.add(post.postId))];
}

/// 触发置顶状态变更并在失败时向当前有效页面弹出错误提示 `SnackBar`。
Future<void> changeProfilePin(
  BuildContext context,
  ProfilePinController controller,
  V2Post post, {
  required bool pinned,
}) async {
  try {
    await controller.setPinned(post, pinned: pinned);
  } catch (error) {
    // 仅当页面仍挂载且控制器未过期时才展示提示，避免切号后串台提示
    if (context.mounted && controller.isCurrent) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    }
  }
}
