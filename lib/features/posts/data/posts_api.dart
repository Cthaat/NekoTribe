// 帖子领域核心 REST API 客户端：提供信息流查询、帖子/投票/评论 CRUD、点赞与书签、
// 转发/回复引用链、热榜与标签检索、内容举报及推荐负反馈等全部服务端交互，
// 并对关键写操作回执与响应信封执行一致性校验，避免异常代理或脏响应污染客户端状态。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../../users/domain/user_models.dart';
import '../domain/post_models.dart';
import '../domain/post_markdown.dart';
import '../domain/post_poll.dart';

/// 发帖请求收到异常或不匹配的回执时抛出，表示客户端无法确认新帖已正确入库。
class UnconfirmedPostError implements Exception {
  const UnconfirmedPostError();
}

/// 编辑帖子请求未通过响应信封或权限/正文回执校验时抛出。
class UnconfirmedPostUpdateError implements Exception {
  const UnconfirmedPostUpdateError();
}

/// 转发帖子请求返回的新帖 ID 非法或未正确指向原帖时抛出。
class UnconfirmedRetweetError implements Exception {
  const UnconfirmedRetweetError();
}

/// 帖子点赞/取消点赞后的服务端回执状态。
typedef PostLikeReceipt = ({bool isLiked, int likesCount});

/// 帖子、评论、投票与标签相关的 V2 API 客户端。
class PostsApi {
  PostsApi(this._client);

  final ApiClient _client;

  /// 分页查询给指定帖子点赞的用户列表，每页固定 20 条，支持传入 `cancelToken` 取消。
  Future<PagedResult<V2PublicUser>> postLikers(
    int postId, {
    required int page,
    required CancelToken cancelToken,
  }) {
    return _client.requestPaged<V2PublicUser>(
      '${ApiPaths.posts}/$postId/likes',
      query: {'page': page, 'page_size': 20},
      cancelToken: cancelToken,
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 分页查询帖子信息流（支持 `timeline` 模式、游标、语言筛选与排序参数）。
  Future<PagedResult<V2Post>> getFeed({
    String mode = 'home',
    int page = 1,
    int size = 20,
    String? cursor,
    String? language,
    String? sort,
  }) {
    final query = <String, dynamic>{
      'timeline': mode,
      'page': page,
      'page_size': size,
    };
    if (cursor != null) query['cursor'] = cursor;
    if (language != null) query['language'] = language;
    if (sort != null) query['sort'] = sort;
    return _client.requestPaged<V2Post>(
      ApiPaths.posts,
      query: query,
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 按用户名分页查询目标用户发布的帖子列表。
  Future<PagedResult<V2Post>> getUserPosts(
    String username, {
    int page = 1,
    int size = 20,
    String mode = 'posts',
  }) {
    return _client.requestPaged<V2Post>(
      '${ApiPaths.users}/$username/posts',
      query: {'page': page, 'page_size': size, 'sort': mode},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 按数字用户 ID 分页查询目标用户发布的帖子列表。
  Future<PagedResult<V2Post>> getUserPostsById(
    int userId, {
    int page = 1,
    int size = 20,
    String sort = 'newest',
  }) {
    return _client.requestPaged<V2Post>(
      '${ApiPaths.users}/$userId/posts',
      query: {'page': page, 'page_size': size, 'sort': sort},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 分页查询当前登录用户自己发布的帖子，支持按关键词 `query` 过滤。
  Future<PagedResult<V2Post>> getMyPosts({
    int page = 1,
    int size = 20,
    String sort = 'newest',
    String? query,
  }) {
    return _client.requestPaged<V2Post>(
      ApiPaths.usersMePosts,
      query: {
        'page': page,
        'page_size': size,
        'sort': sort,
        if (query != null && query.isNotEmpty) 'q': query,
      },
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 分页查询当前登录用户点赞过的帖子列表。
  Future<PagedResult<V2Post>> getMyLikes({
    int page = 1,
    int size = 20,
    String sort = 'newest',
  }) {
    return _client.requestPaged<V2Post>(
      ApiPaths.usersMeLikes,
      query: {'page': page, 'page_size': size, 'sort': sort},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 分页查询当前登录用户的全部书签帖子（不含 B21 收藏夹筛选参数）。
  Future<PagedResult<V2Post>> getMyBookmarks({int page = 1, int size = 20}) {
    return _client.requestPaged<V2Post>(
      ApiPaths.usersMeBookmarks,
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 获取单条帖子详情，并校验返回的 `post_id` 与请求目标严格一致。
  Future<V2Post> getPost(int postId) {
    return _client.requestData<V2Post>(
      '${ApiPaths.posts}/$postId',
      decode: (data) {
        final post = toMap(data);
        final id = post['post_id'];
        if (id is! int || id != postId) {
          throw const FormatException('Invalid post detail response');
        }
        return V2Post.fromJson(post);
      },
    );
  }

  /// 获取指定帖子的曝光与互动分析数据（仅作者/有权限者可访问）。
  Future<V2PostAnalytics> getPostAnalytics(int postId) {
    return _client.requestData<V2PostAnalytics>(
      '${ApiPaths.posts}/$postId/analytics',
      decode: (data) => V2PostAnalytics.fromJson(toMap(data)),
    );
  }

  /// 拉取指定帖子附带的最新投票状态。
  Future<V2PostPoll> getPoll(int postId, {CancelToken? cancelToken}) {
    return _client.requestData<V2PostPoll>(
      '${ApiPaths.posts}/$postId/poll',
      cancelToken: cancelToken,
      decode: (data) => V2PostPoll.fromJson(toMap(data)),
    );
  }

  /// 对帖子投票提交所选选项 ID 列表，并返回更新后的投票统计。
  Future<V2PostPoll> votePoll(
    int postId,
    List<int> optionIds, {
    CancelToken? cancelToken,
  }) {
    return _client.requestData<V2PostPoll>(
      '${ApiPaths.posts}/$postId/poll/vote',
      method: 'POST',
      data: {'option_ids': optionIds},
      cancelToken: cancelToken,
      decode: (data) => V2PostPoll.fromJson(toMap(data)),
    );
  }

  /// 发布新帖子（含普通、回复、引用、转发、投票与 Markdown 变体）。
  ///
  /// 解码阶段校验新帖 ID 有效且不与任何关联父帖 ID 冲突，同时验证关联引用 ID、
  /// 投票对象及 Markdown 原文已原样落盘，否则抛出 `UnconfirmedPostError`。
  Future<V2Post> createPost({
    required String content,
    String postType = 'normal',
    String visibility = 'public',
    String? language,
    String? location,
    int? replyToPostId,
    int? quotedPostId,
    int? repostOfPostId,
    List<int> mediaIds = const [],
    List<String> tags = const [],
    List<int> mentionUserIds = const [],
    V2CreatePostPoll? poll,
    String? markdown,
  }) {
    final body = <String, dynamic>{
      'content': content,
      'post_type': postType,
      'visibility': visibility,
      if (language != null) 'language': language,
      if (location != null) 'location': location,
      if (replyToPostId != null) 'reply_to_post_id': replyToPostId,
      if (quotedPostId != null) 'quoted_post_id': quotedPostId,
      if (repostOfPostId != null) 'repost_of_post_id': repostOfPostId,
      if (mediaIds.isNotEmpty) 'media_ids': mediaIds,
      if (tags.isNotEmpty) 'tag_names': tags,
      if (mentionUserIds.isNotEmpty) 'mention_user_ids': mentionUserIds,
      if (poll != null) 'poll': poll.toJson(),
      if (markdown != null) 'markdown': markdown,
    };
    return _client.requestData<V2Post>(
      ApiPaths.posts,
      method: 'POST',
      data: body,
      decode: (data) {
        final receipt = toMap(data);
        final created = receipt['post_id'];
        // 核对新生成 ID 有效、不会自引用，且所有父级关联关系与请求一致。
        if (!_isPostId(created) ||
            created == replyToPostId ||
            created == repostOfPostId ||
            created == quotedPostId ||
            receipt['reply_to_post_id'] != replyToPostId ||
            receipt['repost_of_post_id'] != repostOfPostId ||
            receipt['quoted_post_id'] != quotedPostId) {
          throw const UnconfirmedPostError();
        }
        final post = V2Post.fromJson(receipt);
        // 确认请求附带的投票与 Markdown 正文在服务端回执中未被静默丢弃或改写。
        if ((poll != null && post.poll == null) ||
            (markdown != null && post.markdown != markdown)) {
          throw const UnconfirmedPostError();
        }
        return post;
      },
    );
  }

  /// 局部编辑已发布帖子的文本、可见性、标签、媒体或 Markdown 正文。
  ///
  /// 严格校验完整响应信封（`code == 200`、`message == 'post updated'`、`meta == null`）、
  /// 作者有效性与 `can_delete == true` 权限回执，防止将未生效响应误判为更新成功。
  Future<V2Post> updatePost({
    required int postId,
    String? content,
    String? visibility,
    String? language,
    String? location,
    List<String>? tags,
    List<int>? mediaIds,
    PostMarkdownUpdate? markdown,
  }) {
    return _client.requestData<V2Post>(
      '${ApiPaths.posts}/$postId',
      method: 'PATCH',
      data: {
        if (content != null) 'content': content,
        if (visibility != null) 'visibility': visibility,
        if (language != null) 'language': language,
        if (location != null) 'location': location,
        if (tags != null) 'tag_names': tags,
        if (mediaIds != null) 'media_ids': mediaIds,
        if (markdown != null) 'markdown': markdown.body,
      },
      // 显式校验响应信封与核心回执字段，避免中间件伪造 200 响应导致编辑静默丢失。
      validateSuccessEnvelope: (value) {
        final envelope = toMap(value);
        final post = toMap(envelope['data']);
        if (envelope['code'] != 200 ||
            envelope['message'] != 'post updated' ||
            !envelope.containsKey('meta') ||
            envelope['meta'] != null ||
            post['post_id'] != postId ||
            !_isPostId(toMap(post['author'])['user_id']) ||
            toMap(post['viewer_state'])['can_delete'] != true ||
            (markdown != null && post['markdown'] != markdown.body)) {
          throw const UnconfirmedPostUpdateError();
        }
      },
      decode: (data) => V2Post.fromJson(toMap(data)),
    );
  }

  /// 删除指定帖子，并校验标准删除信封结构（`data == null` 且 `meta == null`）。
  Future<void> deletePost(int postId) async {
    await _client.request<void>(
      '${ApiPaths.posts}/$postId',
      method: 'DELETE',
      decode: (_) {},
      validateSuccessEnvelope: (value) {
        if (value is! Map<String, Object?> ||
            value['code'] != 200 ||
            value['message'] != 'post deleted' ||
            !value.containsKey('data') ||
            value['data'] != null ||
            !value.containsKey('meta') ||
            value['meta'] != null) {
          throw const FormatException('Invalid post delete response');
        }
      },
    );
  }

  /// 点赞指定帖子并返回权威点赞状态与计数。
  Future<PostLikeReceipt> likePost(int postId) => _setPostLike(postId, 'POST');

  /// 取消点赞指定帖子并返回权威点赞状态与计数。
  Future<PostLikeReceipt> unlikePost(int postId) =>
      _setPostLike(postId, 'DELETE');

  /// 统一的帖子点赞写操作实现，校验返回计数为 JS 安全非负整数。
  Future<PostLikeReceipt> _setPostLike(int postId, String method) {
    return _client.requestData<PostLikeReceipt>(
      '${ApiPaths.posts}/$postId/likes',
      method: method,
      decode: (data) {
        final body = toMap(data);
        final count = body['likes_count'];
        final liked = body['is_liked'];
        if (body['post_id'] != postId ||
            liked is! bool ||
            count is! num ||
            !count.isFinite ||
            count < 0 ||
            count > 9007199254740991 ||
            count != count.truncate()) {
          throw const FormatException('Invalid post like response');
        }
        return (isLiked: liked, likesCount: count.toInt());
      },
    );
  }

  /// 收藏指定帖子并返回最新的浏览者状态。
  Future<V2ViewerPostState> bookmarkPost(int postId) =>
      _setPostBookmark(postId, 'POST');

  /// 取消收藏指定帖子并返回最新的浏览者状态。
  Future<V2ViewerPostState> unbookmarkPost(int postId) =>
      _setPostBookmark(postId, 'DELETE');

  /// 统一的帖子书签写操作实现，校验回执中的 `post_id` 与布尔 `is_bookmarked`。
  Future<V2ViewerPostState> _setPostBookmark(int postId, String method) {
    return _client.requestData<V2ViewerPostState>(
      '${ApiPaths.posts}/$postId/bookmarks',
      method: method,
      decode: (data) {
        final body = toMap(data);
        if (body['post_id'] != postId || body['is_bookmarked'] is! bool) {
          throw const FormatException('Invalid post bookmark response');
        }
        return V2ViewerPostState.fromJson(body);
      },
    );
  }

  /// 转发指定帖子，并校验新生成的转发帖 ID 有效且 `repost_of_post_id` 指向原帖。
  Future<V2Post> createRetweet({
    required int postId,
    required String content,
    String visibility = 'public',
  }) {
    return _client.requestData<V2Post>(
      '${ApiPaths.posts}/$postId/retweets',
      method: 'POST',
      data: {'content': content, 'visibility': visibility},
      decode: (data) {
        final body = toMap(data);
        final created = body['post_id'];
        if (body['repost_of_post_id'] != postId ||
            !_isPostId(created) ||
            created == postId) {
          throw const UnconfirmedRetweetError();
        }
        return V2Post.fromJson(body);
      },
    );
  }

  /// 校验数值是否为 `[1, Number.MAX_SAFE_INTEGER]` 范围内的正整数 ID。
  static bool _isPostId(Object? value) =>
      value is num &&
      value >= 1 &&
      value <= 9007199254740991 &&
      value == value.truncate();

  /// 分页查询某帖子的直接回复帖子列表。
  Future<PagedResult<V2Post>> getReplies(
    int postId, {
    int page = 1,
    int size = 20,
    String sort = 'newest',
  }) {
    return _getPostReferences(
      postId,
      'replies',
      page: page,
      size: size,
      sort: sort,
    );
  }

  /// 分页查询某帖子的转发帖子列表。
  Future<PagedResult<V2Post>> getRetweets(
    int postId, {
    int page = 1,
    int size = 20,
    String sort = 'oldest',
  }) {
    return _getPostReferences(
      postId,
      'retweets',
      page: page,
      size: size,
      sort: sort,
    );
  }

  /// 复用的帖子关联子资源（`replies` / `retweets`）分页拉取方法。
  Future<PagedResult<V2Post>> _getPostReferences(
    int postId,
    String kind, {
    required int page,
    required int size,
    required String sort,
  }) {
    return _client.requestPaged<V2Post>(
      '${ApiPaths.posts}/$postId/$kind',
      query: {'page': page, 'page_size': size, 'sort': sort},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 分页获取指定帖子的评论列表。
  Future<PagedResult<V2Comment>> getComments(
    int postId, {
    int page = 1,
    int size = 20,
  }) {
    return _client.requestPaged<V2Comment>(
      '${ApiPaths.posts}/$postId/comments',
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2Comment.fromJson(toMap(item)),
    );
  }

  /// 按 `comment_id` 定向定位单条评论（用于通知跳转），找不到匹配项时返回 `null`。
  Future<V2Comment?> getComment(int postId, int commentId) async {
    final page = await _client.requestPaged<V2Comment>(
      '${ApiPaths.posts}/$postId/comments',
      query: {'comment_id': commentId},
      decodeItem: (item) => V2Comment.fromJson(toMap(item)),
    );
    for (final item in page.items) {
      if (item.postId == postId && item.commentId == commentId) return item;
    }
    return null;
  }

  /// 发表帖子评论或回复某条父评论（指定 `parentCommentId`）。
  Future<V2Comment> createComment({
    required int postId,
    required String content,
    int? parentCommentId,
  }) {
    final body = <String, dynamic>{
      'content': content,
      if (parentCommentId != null) 'parent_comment_id': parentCommentId,
    };
    return _client.requestData<V2Comment>(
      '${ApiPaths.posts}/$postId/comments',
      method: 'POST',
      data: body,
      decode: (data) => V2Comment.fromJson(toMap(data)),
    );
  }

  /// 删除指定 ID 的评论。
  Future<void> deleteComment(int commentId) async {
    await _client.request<void>(
      '${ApiPaths.comments}/$commentId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 点赞评论并返回权威点赞状态与计数。
  Future<CommentLikeState> likeComment(int commentId) =>
      _setCommentLike(commentId, liked: true);

  /// 取消点赞评论并返回权威点赞状态与计数。
  Future<CommentLikeState> unlikeComment(int commentId) =>
      _setCommentLike(commentId, liked: false);

  /// 统一的评论点赞写操作实现，校验返回评论 ID 及非负整数计数。
  Future<CommentLikeState> _setCommentLike(
    int commentId, {
    required bool liked,
  }) {
    return _client.requestData<CommentLikeState>(
      '${ApiPaths.comments}/$commentId/likes',
      method: liked ? 'POST' : 'DELETE',
      decode: (data) {
        final body = toMap(data);
        final count = body['likes_count'];
        final state = body['is_liked'];
        if (body['comment_id'] != commentId ||
            state is! bool ||
            count is! num ||
            !count.isFinite ||
            count < 0 ||
            count != count.truncate()) {
          throw const FormatException('Invalid comment like response');
        }
        return (isLiked: state, likesCount: count.toInt());
      },
    );
  }

  /// 按关键词分页搜索帖子。
  Future<PagedResult<V2Post>> searchPosts({
    required String query,
    int page = 1,
    int size = 20,
  }) {
    return _client.requestPaged<V2Post>(
      ApiPaths.posts,
      query: {'q': query, 'page': page, 'page_size': size},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 获取前 `limit` 条热门趋势帖子列表（不带分页元数据）。
  Future<List<V2Post>> getTrending({int limit = 10}) {
    return _client.requestList<V2Post>(
      ApiPaths.postsTrending,
      query: {'limit': limit},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 分页获取热门趋势帖子列表。
  Future<PagedResult<V2Post>> getTrendingPage({
    required int page,
    int size = 20,
  }) => _client.requestPaged<V2Post>(
    ApiPaths.postsTrending,
    query: {'page': page, 'page_size': size},
    decodeItem: (item) => V2Post.fromJson(toMap(item)),
  );

  /// 获取热门话题标签列表。
  Future<List<V2TagItem>> getTrendingTags({int limit = 10}) {
    return _client.requestList<V2TagItem>(
      ApiPaths.tagsTrending,
      query: {'page_size': limit},
      decodeItem: (item) => V2TagItem.fromJson(toMap(item)),
    );
  }

  /// 按前缀/关键词联想搜索话题标签（最多返回 6 条供编辑器自动补全）。
  Future<List<V2TagItem>> searchTags(String query) {
    return _client.requestList<V2TagItem>(
      ApiPaths.tags,
      query: {'q': query, 'page_size': 6},
      decodeItem: (item) => V2TagItem.fromJson(toMap(item)),
    );
  }

  /// 分页获取指定话题标签下的帖子列表；路径段对标签名进行 URL 编码以支持中文及特殊字符。
  Future<PagedResult<V2Post>> getPostsByTag(
    String tag, {
    int page = 1,
    int size = 20,
  }) {
    return _client.requestPaged<V2Post>(
      '${ApiPaths.tags}/${Uri.encodeComponent(tag)}/posts',
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  /// 获取指定话题标签的汇总分析数据（帖数、作者数、浏览、点赞与互动分）。
  Future<V2TagAnalytics> getTagAnalytics(String tag) {
    return _client.requestData<V2TagAnalytics>(
      '${ApiPaths.tags}/${Uri.encodeComponent(tag)}/analytics',
      decode: (value) => V2TagAnalytics.fromJson(toMap(value)),
    );
  }

  /// 提交对帖子、评论或用户等目标的违规举报工单。
  Future<void> reportContent({
    required String targetType,
    required int targetId,
    required String reason,
    String? description,
    String? evidenceUrl,
  }) async {
    await _client.request<void>(
      ApiPaths.reports,
      method: 'POST',
      data: {
        'target_type': targetType,
        'target_id': targetId,
        'reason': reason,
        if (description != null) 'description': description,
        if (evidenceUrl != null) 'evidence_url': evidenceUrl,
      },
      decode: (_) {},
    );
  }

  /// 上报推荐流中用户对单条帖子的反馈信号（如“不感兴趣”），并校验服务端返回 `accepted == true`。
  Future<void> recordRecommendationFeedback({
    required int postId,
    required String feedback,
  }) async {
    await _client.request<void>(
      ApiPaths.recommendationsFeedback,
      method: 'POST',
      data: {
        'resource_type': 'post',
        'resource_id': postId,
        'action': feedback,
      },
      decode: (value) {
        if (toMap(value)['accepted'] != true) {
          throw const FormatException(
            'Recommendation feedback was not accepted.',
          );
        }
      },
    );
  }
}
