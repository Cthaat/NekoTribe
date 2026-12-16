// 群组模块数据层 API 封装，负责群组资料、成员治理、邀请流转、审计日志、群内帖子、投票与评论等 V2 接口请求。
// 依赖 `ApiClient` 执行网络调用与分页解包，并对群详情、发帖、置顶、点赞及首页动态等关键回执做一致性校验，防止跨群或脏数据污染状态。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_poll.dart';
import '../domain/group_models.dart';

/// 群组相关后端接口访问入口，封装所有 `/groups` 及其子资源的 HTTP 读写操作。
class GroupsApi {
  /// 使用共享的 `ApiClient` 实例构造群组接口客户端。
  GroupsApi(this._client);

  final ApiClient _client;

  /// 分页获取指定群组的管理审计日志；调用方需传入 `cancelToken` 以便在会话切换或页面销毁时中止请求。
  Future<PagedResult<V2GroupAuditEntry>> auditLogs(
    int groupId, {
    required int page,
    required CancelToken cancelToken,
  }) {
    return _client.requestPaged<V2GroupAuditEntry>(
      '${ApiPaths.groups}/$groupId/audit-logs',
      query: {'page': page, 'page_size': 20},
      cancelToken: cancelToken,
      decodeItem: (item) => V2GroupAuditEntry.fromJson(toMap(item)),
    );
  }

  /// 分页查询群组目录，支持按发现模式、分类、隐私级别与关键字筛选。
  Future<PagedResult<V2Group>> list({
    String mode = 'discover',
    String? category,
    String? privacy,
    String? search,
    int page = 1,
    int size = 20,
  }) {
    final query = <String, dynamic>{
      'mode': mode,
      'page': page,
      'page_size': size,
    };
    // 仅在存在有效筛选条件时附加查询参数，避免向后端传递空过滤值。
    if (category != null) query['category'] = category;
    if (privacy != null) query['privacy'] = privacy;
    if (search != null && search.isNotEmpty) query['q'] = search;
    return _client.requestPaged<V2Group>(
      ApiPaths.groups,
      query: query,
      decodeItem: (item) => V2Group.fromJson(toMap(item)),
    );
  }

  /// 获取热门群组推荐列表。
  Future<List<V2Group>> popular({int limit = 10}) {
    return _client.requestList<V2Group>(
      ApiPaths.groupsPopular,
      query: {'limit': limit},
      decodeItem: (item) => V2Group.fromJson(toMap(item)),
    );
  }

  /// 分页获取当前登录用户已加入的群组列表，支持按分类、隐私与关键词过滤。
  Future<PagedResult<V2Group>> myGroups({
    int page = 1,
    int size = 20,
    String? category,
    String? privacy,
    String? search,
  }) {
    return _client.requestPaged<V2Group>(
      ApiPaths.usersMeGroups,
      query: {
        'page': page,
        'page_size': size,
        if (category != null) 'category': category,
        if (privacy != null) 'privacy': privacy,
        if (search != null && search.isNotEmpty) 'q': search,
      },
      decodeItem: (item) => V2Group.fromJson(toMap(item)),
    );
  }

  /// 通过群组 `slug` 获取群组详情，URL 路径段经 `Uri.encodeComponent` 编码并校验回执匹配。
  Future<V2Group> getGroup(String slug) {
    return _client.requestData<V2Group>(
      '${ApiPaths.groups}/by-slug/${Uri.encodeComponent(slug)}',
      decode: (data) => _decodeGroupDetail(data, slug: slug),
    );
  }

  /// 通过数字 `groupId` 获取群组详情，并校验回执中的群组标识一致性。
  Future<V2Group> getGroupById(int groupId) {
    return _client.requestData<V2Group>(
      '${ApiPaths.groups}/$groupId',
      decode: (data) => _decodeGroupDetail(data, groupId: groupId),
    );
  }

  /// 校验群组详情响应体：要求 `group_id` 为 JS 安全正整数且与请求的 `groupId`/`slug` 完全一致。
  V2Group _decodeGroupDetail(Object? data, {int? groupId, String? slug}) {
    final group = toMap(data);
    final id = group['group_id'];
    // 防止异常 ID（越界/非正数）或服务端返回错位群组导致页面展示跨群数据。
    if (id is! int ||
        id <= 0 ||
        id > 9007199254740991 ||
        (groupId != null && id != groupId) ||
        (slug != null && group['slug'] != slug)) {
      throw const FormatException('Invalid group detail response');
    }
    return V2Group.fromJson(group);
  }

  /// 创建新群组，空头像/封面链接会先规范化为 `null` 再提交。
  Future<V2Group> createGroup({
    required String name,
    required String description,
    String? avatarUrl,
    String? coverUrl,
    String privacy = 'public',
    String? category,
    List<String> tags = const [],
    bool joinApproval = false,
    String postPermission = 'all',
  }) {
    return _client.requestData<V2Group>(
      ApiPaths.groups,
      method: 'POST',
      data: {
        'name': name,
        'description': description,
        'avatar_url': _nullableUrl(avatarUrl),
        'cover_url': _nullableUrl(coverUrl),
        'privacy': privacy,
        'category': category,
        'tags': tags,
        'join_approval': joinApproval,
        'post_permission': postPermission,
      },
      decode: (data) => V2Group.fromJson(toMap(data)),
    );
  }

  /// 局部更新群组资料与权限设置，仅将非空字段写入 `PATCH` 请求体以避免覆盖未改动项。
  Future<V2Group> updateGroup({
    required int groupId,
    String? name,
    String? description,
    String? avatarUrl,
    String? coverUrl,
    String? privacy,
    String? category,
    List<String>? tags,
    bool? joinApproval,
    String? postPermission,
  }) {
    final body = <String, dynamic>{};
    if (name != null) body['name'] = name;
    if (description != null) body['description'] = description;
    if (avatarUrl != null) body['avatar_url'] = _nullableUrl(avatarUrl);
    if (coverUrl != null) body['cover_url'] = _nullableUrl(coverUrl);
    if (privacy != null) body['privacy'] = privacy;
    if (category != null) body['category'] = category;
    if (tags != null) body['tags'] = tags;
    if (joinApproval != null) body['join_approval'] = joinApproval;
    if (postPermission != null) body['post_permission'] = postPermission;
    return _client.requestData<V2Group>(
      '${ApiPaths.groups}/$groupId',
      method: 'PATCH',
      data: body,
      decode: (data) => V2Group.fromJson(toMap(data)),
    );
  }

  /// 解散并删除指定群组。
  Future<void> deleteGroup(int groupId) async {
    await _client.request<void>(
      '${ApiPaths.groups}/$groupId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 读取当前用户在指定群组中的消息通知偏好。
  Future<V2GroupNotificationPreference> getNotificationPreference(int groupId) {
    return _client.requestData<V2GroupNotificationPreference>(
      '${ApiPaths.groups}/$groupId/notification-preference',
      decode: (data) => V2GroupNotificationPreference.fromJson(toMap(data)),
    );
  }

  /// 更新当前用户在指定群组中的消息通知开关状态。
  Future<V2GroupNotificationPreference> setNotificationPreference({
    required int groupId,
    required bool isEnabled,
  }) {
    return _client.requestData<V2GroupNotificationPreference>(
      '${ApiPaths.groups}/$groupId/notification-preference',
      method: 'PUT',
      data: {'is_enabled': isEnabled},
      decode: (data) => V2GroupNotificationPreference.fromJson(toMap(data)),
    );
  }

  /// 根据邀请码查询群组及邀请人预览信息，供加入前展示。
  Future<V2GroupInvitePreview> previewInvite(String code) {
    return _client.requestData<V2GroupInvitePreview>(
      '${ApiPaths.groups}/invite-codes/${Uri.encodeComponent(code)}',
      decode: (data) => V2GroupInvitePreview.fromJson(toMap(data)),
    );
  }

  /// 申请或直接加入指定群组，可选附带入群申请附言或邀请码。
  Future<V2GroupMembership> joinGroup(
    int groupId, {
    String? message,
    String? inviteCode,
  }) {
    return _client.requestData<V2GroupMembership>(
      '${ApiPaths.groups}/$groupId/members/current',
      method: 'POST',
      data: {
        if (message != null) 'message': message,
        if (inviteCode != null) 'invite_code': inviteCode,
      },
      decode: (data) => V2GroupMembership.fromJson(toMap(data)),
    );
  }

  /// 退出指定群组。
  Future<void> leaveGroup(int groupId) async {
    await _client.request<void>(
      '${ApiPaths.groups}/$groupId/members/current',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 分页查询群组成员列表，可选按成员角色过滤。
  Future<PagedResult<V2GroupMember>> members(
    int groupId, {
    int page = 1,
    int size = 30,
    String? role,
  }) {
    final query = <String, dynamic>{'page': page, 'page_size': size};
    if (role != null) query['role'] = role;
    return _client.requestPaged<V2GroupMember>(
      '${ApiPaths.groups}/$groupId/members',
      query: query,
      decodeItem: (item) => V2GroupMember.fromJson(toMap(item)),
    );
  }

  /// 审批待审核的入群申请（通过或拒绝）。
  Future<V2GroupMemberStatus> approveMember({
    required int groupId,
    required int memberId,
    required bool approved,
  }) {
    return _client.requestData<V2GroupMemberStatus>(
      '${ApiPaths.groups}/$groupId/members/$memberId/approval-status',
      method: 'PUT',
      data: {'approved': approved},
      decode: (data) => V2GroupMemberStatus.fromJson(toMap(data)),
    );
  }

  /// 将指定用户移出群组。
  Future<void> removeMember({required int groupId, required int userId}) async {
    await _client.request<void>(
      '${ApiPaths.groups}/$groupId/members/$userId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 调整指定群组成员的角色（如普通成员、版主、管理员）。
  Future<V2GroupMemberStatus> changeMemberRole({
    required int groupId,
    required int userId,
    required String role,
  }) {
    return _client.requestData<V2GroupMemberStatus>(
      '${ApiPaths.groups}/$groupId/members/$userId/role',
      method: 'PATCH',
      data: {'role': role},
      decode: (data) => V2GroupMemberStatus.fromJson(toMap(data)),
    );
  }

  /// 对指定群组成员实施有时限的禁言，并可选记录禁言原因。
  Future<V2GroupMemberStatus> muteMember({
    required int groupId,
    required int userId,
    required int durationHours,
    String? reason,
  }) {
    return _client.requestData<V2GroupMemberStatus>(
      '${ApiPaths.groups}/$groupId/members/$userId/mute-status',
      method: 'PUT',
      data: {
        'duration_hours': durationHours,
        if (reason != null) 'reason': reason,
      },
      decode: (data) => V2GroupMemberStatus.fromJson(toMap(data)),
    );
  }

  /// 解除指定群组成员的禁言状态。
  Future<V2GroupMemberStatus> unmuteMember({
    required int groupId,
    required int userId,
  }) {
    return _client.requestData<V2GroupMemberStatus>(
      '${ApiPaths.groups}/$groupId/members/$userId/mute-status',
      method: 'DELETE',
      decode: (data) => V2GroupMemberStatus.fromJson(toMap(data)),
    );
  }

  /// 将群主所有权转让给群内指定成员。
  Future<void> transferOwnership({
    required int groupId,
    required int newOwnerId,
  }) async {
    await _client.request<void>(
      '${ApiPaths.groups}/$groupId/ownership',
      method: 'PUT',
      data: {'new_owner_id': newOwnerId},
      decode: (_) {},
    );
  }

  /// 分页获取单个群组内的帖子列表；`type` 为 `all` 时不传类型过滤参数。
  Future<PagedResult<V2GroupPost>> posts(
    int groupId, {
    int page = 1,
    int size = 20,
    String type = 'all',
  }) {
    final query = <String, dynamic>{'page': page, 'page_size': size};
    if (type != 'all') query['type'] = type;
    return _client.requestPaged<V2GroupPost>(
      '${ApiPaths.groups}/$groupId/posts',
      query: query,
      decodeItem: (item) => V2GroupPost.fromJson(toMap(item)),
    );
  }

  /// 分页获取首页聚合的群组动态流，并强制校验每条动态的帖子 ID、群组 ID 与群名称有效性。
  Future<PagedResult<V2GroupPost>> homeActivity({
    required int page,
    int size = 20,
  }) => _client.requestPaged<V2GroupPost>(
    ApiPaths.groupActivity,
    query: {'page': page, 'page_size': size},
    decodeItem: (item) {
      final data = toMap(item);
      final postId = data['post_id'];
      final groupId = data['group_id'];
      final groupName = data['group_name'];
      // 首页聚合卡片依赖 group_id 与 group_name 渲染来源标签和跳转路由，缺失或越界时直接拒绝该页。
      if (postId is! int ||
          postId < 1 ||
          postId > 9007199254740991 ||
          groupId is! int ||
          groupId < 1 ||
          groupId > 9007199254740991 ||
          groupName is! String ||
          groupName.trim().isEmpty) {
        throw const FormatException('Invalid group activity post');
      }
      return V2GroupPost.fromJson(data);
    },
  );

  /// 获取群内单篇帖子的完整详情。
  Future<V2GroupPost> getPost({required int groupId, required int postId}) {
    return _client.requestData<V2GroupPost>(
      '${ApiPaths.groups}/$groupId/posts/$postId',
      decode: (data) => V2GroupPost.fromJson(toMap(data)),
    );
  }

  /// 获取群内帖子关联的投票详情与当前投票统计。
  Future<V2PostPoll> getPoll({
    required int groupId,
    required int postId,
    CancelToken? cancelToken,
  }) {
    return _client.requestData<V2PostPoll>(
      '${ApiPaths.groups}/$groupId/posts/$postId/poll',
      cancelToken: cancelToken,
      decode: (data) => V2PostPoll.fromJson(toMap(data)),
    );
  }

  /// 对群内帖子关联的投票提交选项 ID 列表，并返回最新投票结果。
  Future<V2PostPoll> votePoll({
    required int groupId,
    required int postId,
    required List<int> optionIds,
    CancelToken? cancelToken,
  }) {
    return _client.requestData<V2PostPoll>(
      '${ApiPaths.groups}/$groupId/posts/$postId/poll/vote',
      method: 'POST',
      data: {'option_ids': optionIds},
      cancelToken: cancelToken,
      decode: (data) => V2PostPoll.fromJson(toMap(data)),
    );
  }

  /// 在指定群组中发布新帖子或公告，支持附加图片、投票和 Markdown 正文。
  /// 对服务端返回的发帖回执执行严格核验，确保归属群组、公告标记、安全整型 `post_id` 及附件回显无误。
  Future<V2GroupPost> createPost({
    required int groupId,
    required String content,
    bool isAnnouncement = false,
    List<String> mediaUrls = const [],
    V2CreatePostPoll? poll,
    String? markdown,
    CancelToken? cancelToken,
  }) {
    return _client.requestData<V2GroupPost>(
      '${ApiPaths.groups}/$groupId/posts',
      method: 'POST',
      cancelToken: cancelToken,
      data: {
        'content': content,
        'is_announcement': isAnnouncement,
        if (mediaUrls.isNotEmpty) 'media_urls': mediaUrls,
        if (poll != null) 'poll': poll.toJson(),
        if (markdown != null) 'markdown': markdown,
      },
      decode: (data) {
        final body = toMap(data);
        final postId = body['post_id'];
        // 核验发帖回执的群组归属、公告标记与 JS 安全整型 ID，避免异常响应误入列表。
        if (body['group_id'] != groupId ||
            body['is_announcement'] != isAnnouncement ||
            postId is! num ||
            !postId.isFinite ||
            postId < 1 ||
            postId > 9007199254740991 ||
            postId != postId.truncate()) {
          throw const FormatException('Invalid group post receipt');
        }
        final post = V2GroupPost.fromJson(body);
        // 若提交了投票或 Markdown 正文，必须确认服务端回执已完整持久化对应附件。
        if ((poll != null && post.poll == null) ||
            (markdown != null && post.markdown != markdown)) {
          throw const FormatException('Invalid group post attachment receipt');
        }
        return post;
      },
    );
  }

  /// 分页获取当前用户收到的群组邀请，可选通过 `inviteId` 精确定位单条邀请。
  Future<PagedResult<V2GroupInvite>> myInvites({
    int page = 1,
    int size = 20,
    int? inviteId,
  }) {
    return _client.requestPaged<V2GroupInvite>(
      ApiPaths.usersMeGroupInvites,
      query: {
        'page': page,
        'page_size': size,
        if (inviteId != null) 'invite_id': inviteId,
      },
      decodeItem: (item) => V2GroupInvite.fromJson(toMap(item)),
    );
  }

  /// 为指定群组创建邀请（可生成公开邀请码或发送定向用户邀请）。
  Future<V2GroupInvite> createInvite(int groupId, Map<String, dynamic> body) {
    return _client.requestData<V2GroupInvite>(
      '${ApiPaths.groups}/$groupId/invites',
      method: 'POST',
      data: body,
      decode: (data) => V2GroupInvite.fromJson(toMap(data)),
    );
  }

  /// 分页查询指定群组发出的历史邀请记录，支持通过 `cancelToken` 取消在途请求。
  Future<PagedResult<V2GroupInvite>> groupInvites(
    int groupId, {
    int page = 1,
    int size = 20,
    CancelToken? cancelToken,
  }) {
    return _client.requestPaged<V2GroupInvite>(
      '${ApiPaths.groups}/$groupId/invites',
      query: {'page': page, 'page_size': size},
      cancelToken: cancelToken,
      decodeItem: (item) => V2GroupInvite.fromJson(toMap(item)),
    );
  }

  /// 对收到的定向群组邀请提交接受或拒绝响应。
  Future<V2GroupInviteResponse> respondInvite({
    required int inviteId,
    required bool accept,
  }) {
    return _client.requestData<V2GroupInviteResponse>(
      '${ApiPaths.groups}/invites/$inviteId/responses',
      method: 'POST',
      data: {'accept': accept},
      decode: (data) => V2GroupInviteResponse.fromJson(toMap(data)),
    );
  }

  /// 删除指定群内帖子，管理删帖时可附带操作原因供审计记录。
  Future<void> deleteGroupPost({
    required int groupId,
    required int postId,
    String? reason,
  }) async {
    await _client.request<void>(
      '${ApiPaths.groups}/$groupId/posts/$postId',
      method: 'DELETE',
      data: {'reason': reason},
      decode: (_) {},
    );
  }

  /// 设置或取消群内帖子置顶状态，并校验回执中的 `post_id` 与最终布尔值。
  Future<bool> setGroupPostPinStatus({
    required int groupId,
    required int postId,
    required bool isPinned,
  }) {
    return _client.requestData<bool>(
      '${ApiPaths.groups}/$groupId/posts/$postId/pin-status',
      method: 'PUT',
      data: {'is_pinned': isPinned},
      decode: (data) {
        final body = toMap(data);
        final pinned = body['is_pinned'];
        if (body['post_id'] != postId || pinned is! bool) {
          throw const FormatException('Invalid group post pin receipt');
        }
        return pinned;
      },
    );
  }

  /// 点赞或取消点赞群内帖子（按 `liked` 映射为 `POST`/`DELETE`），返回服务端权威点赞态与总数。
  Future<({bool liked, int count})> setGroupPostLikeStatus({
    required int groupId,
    required int postId,
    required bool liked,
  }) {
    return _client.requestData<({bool liked, int count})>(
      '${ApiPaths.groups}/$groupId/posts/$postId/likes',
      method: liked ? 'POST' : 'DELETE',
      decode: (data) => _reactionReceipt(data, 'post_id', postId),
    );
  }

  /// 分页查询群内帖子的评论列表，支持指定排序方式及按 `commentId` 定位单条评论上下文。
  Future<PagedResult<V2GroupComment>> comments({
    required int groupId,
    required int postId,
    int page = 1,
    int size = 20,
    int? commentId,
    String sort = 'newest',
  }) {
    return _client.requestPaged<V2GroupComment>(
      '${ApiPaths.groups}/$groupId/posts/$postId/comments',
      query: {
        'page': page,
        'page_size': size,
        'sort': sort,
        if (commentId != null) 'comment_id': commentId,
      },
      decodeItem: (item) => V2GroupComment.fromJson(toMap(item)),
    );
  }

  /// 在群内帖子下发表评论或嵌套回复。
  Future<V2GroupComment> createComment({
    required int groupId,
    required int postId,
    required String content,
    int? parentCommentId,
    int? replyToUserId,
  }) {
    return _client.requestData<V2GroupComment>(
      '${ApiPaths.groups}/$groupId/posts/$postId/comments',
      method: 'POST',
      data: {
        'content': content,
        if (parentCommentId != null) 'parent_comment_id': parentCommentId,
        if (replyToUserId != null) 'reply_to_user_id': replyToUserId,
      },
      decode: (data) => V2GroupComment.fromJson(toMap(data)),
    );
  }

  /// 删除群内帖子下的指定评论。
  Future<void> deleteComment({
    required int groupId,
    required int postId,
    required int commentId,
  }) async {
    await _client.request<void>(
      '${ApiPaths.groups}/$groupId/posts/$postId/comments/$commentId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 点赞或取消点赞群内帖子评论，返回经回执校验的点赞状态与计数。
  Future<({bool liked, int count})> setCommentLikeStatus({
    required int groupId,
    required int postId,
    required int commentId,
    required bool liked,
  }) {
    return _client.requestData<({bool liked, int count})>(
      '${ApiPaths.groups}/$groupId/posts/$postId/comments/$commentId/likes',
      method: liked ? 'POST' : 'DELETE',
      decode: (data) => _reactionReceipt(data, 'comment_id', commentId),
    );
  }
}

/// 校验帖子或评论点赞回执的目标 ID、布尔状态与非负安全整数计数，防止异常计数回写 UI。
({bool liked, int count}) _reactionReceipt(
  Object? data,
  String idField,
  int id,
) {
  final body = toMap(data);
  final liked = body['is_liked'];
  final count = body['likes_count'];
  // 确保回执对应当前操作实体且 likes_count 为合法的非负 JS 安全整数。
  if (body[idField] != id ||
      liked is! bool ||
      count is! num ||
      !count.isFinite ||
      count < 0 ||
      count > 9007199254740991 ||
      count != count.truncate()) {
    throw const FormatException('Invalid group reaction receipt');
  }
  return (liked: liked, count: count.toInt());
}

/// 裁剪可选 URL 字符串，纯空白输入归一为 `null` 以明确表示清空字段。
String? _nullableUrl(String? value) {
  final next = value?.trim();
  if (next == null || next.isEmpty) return null;
  return next;
}
