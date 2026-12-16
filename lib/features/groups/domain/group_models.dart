// 群组领域 V2 数据模型定义，涵盖审计日志、成员身份、群组实体、成员状态、通知偏好、邀请记录、群内帖子与评论。
// 由 `GroupsApi` 负责 JSON 反序列化，为群组列表、详情、管理及帖子流界面提供强类型数据与局部不可变更新能力。

import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_markdown.dart';
import '../../posts/domain/post_poll.dart';
import '../../users/domain/user_models.dart';

/// 单条群组管理审计日志记录，描述操作者、动作类型、受影响对象及结构化详情载荷。
class V2GroupAuditEntry {
  /// 从后端审计日志 JSON 构造实体；关键标识字段按严格类型断言解析。
  V2GroupAuditEntry.fromJson(Map<String, dynamic> json)
    : id = json['log_id'] as int,
      groupId = json['group_id'] as int,
      actorId = json['actor_id'] as int,
      targetUserId = json['target_user_id'] as int?,
      targetPostId = json['target_post_id'] as int?,
      targetCommentId = json['target_comment_id'] as int?,
      action = json['action'] as String,
      createdAt = json['created_at'] as String,
      details = json['details'];

  /// 审计日志主键、所属群组 ID 与执行操作的用户 ID。
  final int id, groupId, actorId;

  /// 受影响的用户、帖子或评论 ID（不同审计动作仅填充相关目标）。
  final int? targetUserId, targetPostId, targetCommentId;

  /// 审计动作名称与服务端创建时间字符串。
  final String action, createdAt;

  /// 附加审计详情，可能为原始文本或嵌套 JSON 对象。
  final Object? details;
}

/// 当前登录用户在某个群组中的成员关系快照（包含角色、状态与加入时间）。
class V2GroupMembership {
  /// 构造群组成员关系快照。
  V2GroupMembership({
    required this.isMember,
    this.role,
    this.status,
    this.joinedAt,
  });

  final bool isMember;
  final String? role;
  final String? status;
  final String? joinedAt;

  /// 从后端 `membership` 嵌套对象解析成员关系。
  factory V2GroupMembership.fromJson(Map<String, dynamic> json) {
    return V2GroupMembership(
      isMember: toBool(json['is_member']),
      role: toStrOrNull(json['role']),
      status: toStrOrNull(json['status']),
      joinedAt: toStrOrNull(json['joined_at']),
    );
  }

  /// 返回未加入群组时的默认空成员快照。
  static V2GroupMembership empty() => V2GroupMembership(isMember: false);
}

/// 群组核心实体模型，包含基础资料、权限策略、统计计数及当前用户的成员身份。
class V2Group {
  /// 构造群组实体。
  V2Group({
    required this.groupId,
    required this.name,
    required this.slug,
    required this.description,
    this.avatarUrl,
    this.coverUrl,
    this.category,
    required this.tags,
    required this.owner,
    required this.privacy,
    required this.privacyDesc,
    required this.joinApproval,
    required this.postPermission,
    required this.memberCount,
    required this.postCount,
    required this.isActive,
    required this.membership,
    required this.createdAt,
    required this.updatedAt,
  });

  final int groupId;
  final String name;
  final String slug;
  final String description;
  final String? avatarUrl;
  final String? coverUrl;
  final String? category;
  final List<String> tags;
  final V2PublicUser owner;
  final String privacy;
  final String privacyDesc;
  final bool joinApproval;
  final String postPermission;
  final int memberCount;
  final int postCount;
  final int isActive;
  final V2GroupMembership membership;
  final String createdAt;
  final String updatedAt;

  /// 判断当前用户是否具备在该群组发帖/参与投票等写操作权限。
  /// 必须同时处于 `active` 正常成员状态（排除待审核、禁言、封禁）且角色满足群组的 `postPermission` 策略。
  bool get canWritePosts =>
      membership.status == 'active' &&
      switch (postPermission) {
        'all' => true,
        'moderator_up' => const {'owner', 'admin', 'moderator'}.contains(
          membership.role,
        ),
        'admin_only' => const {'owner', 'admin'}.contains(membership.role),
        // 遇到未知权限策略时默认收紧为不可写，避免前端误放开入口。
        _ => false,
      };

  /// 从后端群组 JSON 反序列化实体，缺失 `membership` 时回退为未加入状态。
  factory V2Group.fromJson(Map<String, dynamic> json) {
    return V2Group(
      groupId: toInt(json['group_id']) ?? 0,
      name: toStr(json['name']),
      slug: toStr(json['slug']),
      description: toStr(json['description']),
      avatarUrl: toStrOrNull(json['avatar_url']),
      coverUrl: toStrOrNull(json['cover_url']),
      category: toStrOrNull(json['category']),
      tags: toList(json['tags'], (e) => toStr(e)),
      owner: V2PublicUser.fromJson(toMap(json['owner'])),
      privacy: toStr(json['privacy'], defaultValue: 'private'),
      privacyDesc: toStr(json['privacy_desc']),
      joinApproval: toBool(json['join_approval']),
      postPermission: toStr(json['post_permission'], defaultValue: 'all'),
      memberCount: toInt(json['member_count']) ?? 0,
      postCount: toInt(json['post_count']) ?? 0,
      isActive: json['is_active'] == 1 ? 1 : 0,
      // 未登录或列表接口未携带当前用户成员信息时，回落为空成员对象。
      membership: json['membership'] is Map<String, dynamic>
          ? V2GroupMembership.fromJson(
              json['membership'] as Map<String, dynamic>,
            )
          : V2GroupMembership.empty(),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 群组成员列表项模型，包含用户公开资料、群内角色、状态、群昵称及禁言截止时间。
class V2GroupMember {
  /// 构造群组成员实体。
  V2GroupMember({
    required this.memberId,
    required this.user,
    required this.role,
    required this.roleDesc,
    required this.status,
    this.nickname,
    this.muteUntil,
    required this.joinedAt,
  });

  final int memberId;
  final V2PublicUser user;
  final String role;
  final String roleDesc;
  final String status;
  final String? nickname;
  final String? muteUntil;
  final String joinedAt;

  /// 从后端成员 JSON 解析成员实体，角色与状态默认回落为 `member`/`active`。
  factory V2GroupMember.fromJson(Map<String, dynamic> json) {
    return V2GroupMember(
      memberId: toInt(json['member_id']) ?? 0,
      user: V2PublicUser.fromJson(toMap(json['user'])),
      role: toStr(json['role'], defaultValue: 'member'),
      roleDesc: toStr(json['role_desc']),
      status: toStr(json['status'], defaultValue: 'active'),
      nickname: toStrOrNull(json['nickname']),
      muteUntil: toStrOrNull(json['mute_until']),
      joinedAt: toStr(json['joined_at']),
    );
  }
}

/// 成员审批、角色变更或禁言操作后返回的局部成员状态回执。
class V2GroupMemberStatus {
  /// 构造成员状态变更回执。
  V2GroupMemberStatus({
    this.memberId,
    this.userId,
    this.status,
    this.role,
    this.muteUntil,
  });

  final int? memberId;
  final int? userId;
  final String? status;
  final String? role;
  final String? muteUntil;

  /// 从接口响应 JSON 解析成员最新状态字段。
  factory V2GroupMemberStatus.fromJson(Map<String, dynamic> json) {
    return V2GroupMemberStatus(
      memberId: toInt(json['member_id']),
      userId: toInt(json['user_id']),
      status: toStrOrNull(json['status']),
      role: toStrOrNull(json['role']),
      muteUntil: toStrOrNull(json['mute_until']),
    );
  }
}

/// 当前用户在单个群组维度下的通知接收偏好设置。
class V2GroupNotificationPreference {
  /// 构造群组通知偏好实体。
  V2GroupNotificationPreference({
    required this.userId,
    required this.groupId,
    required this.isEnabled,
    required this.updatedAt,
  });

  final int userId;
  final int groupId;
  final bool isEnabled;
  final String updatedAt;

  /// 从接口响应 JSON 解析群组通知偏好。
  factory V2GroupNotificationPreference.fromJson(Map<String, dynamic> json) {
    return V2GroupNotificationPreference(
      userId: toInt(json['user_id']) ?? 0,
      groupId: toInt(json['group_id']) ?? 0,
      isEnabled: toBool(json['is_enabled']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 群组邀请码预览结果，用于在用户决定加入前展示目标群组信息、邀请人及附言。
class V2GroupInvitePreview {
  /// 构造邀请预览模型。
  const V2GroupInvitePreview({
    required this.isValid,
    required this.group,
    required this.inviter,
    this.message,
  });

  final bool isValid;
  final V2Group group;
  final V2PublicUser inviter;
  final String? message;

  /// 从邀请码预览接口 JSON 解析预览实体。
  factory V2GroupInvitePreview.fromJson(Map<String, dynamic> json) {
    return V2GroupInvitePreview(
      isValid: toBool(json['is_valid']),
      group: V2Group.fromJson(toMap(json['group'])),
      inviter: V2PublicUser.fromJson(toMap(json['inviter'])),
      message: toStrOrNull(json['message']),
    );
  }
}

/// 用户接受或拒绝定向群组邀请后的服务端回执。
class V2GroupInviteResponse {
  /// 构造邀请响应回执。
  const V2GroupInviteResponse({
    required this.inviteId,
    required this.groupId,
    required this.status,
  });

  final int inviteId;
  final int groupId;
  final String status;

  /// 从邀请响应接口 JSON 解析最新邀请状态。
  factory V2GroupInviteResponse.fromJson(Map<String, dynamic> json) {
    return V2GroupInviteResponse(
      inviteId: toInt(json['invite_id']) ?? 0,
      groupId: toInt(json['group_id']) ?? 0,
      status: toStr(json['status']),
    );
  }
}

/// 群组邀请记录模型，同时兼容公开邀请码（含 `inviteCode`、`maxUses`）与定向用户邀请（含 `invitee`）。
class V2GroupInvite {
  /// 构造群组邀请记录。
  V2GroupInvite({
    required this.inviteId,
    this.inviteCode,
    required this.status,
    this.message,
    this.maxUses,
    required this.usedCount,
    this.expiresAt,
    required this.createdAt,
    this.group,
    required this.inviter,
    this.invitee,
    required this.isValid,
  });

  final int inviteId;
  final String? inviteCode;
  final String status;
  final String? message;
  final int? maxUses;
  final int usedCount;
  final String? expiresAt;
  final String createdAt;
  /// 所属群组摘要原始映射（部分接口仅返回精简字段而非完整 `V2Group`）。
  final Map<String, dynamic>? group;
  final V2PublicUser inviter;

  /// 定向邀请的目标用户；公开邀请码场景下为 `null`。
  final V2PublicUser? invitee;
  final bool isValid;

  /// 从邀请列表或创建邀请接口 JSON 解析邀请记录。
  factory V2GroupInvite.fromJson(Map<String, dynamic> json) {
    return V2GroupInvite(
      inviteId: toInt(json['invite_id']) ?? 0,
      inviteCode: toStrOrNull(json['invite_code']),
      status: toStr(json['status']),
      message: toStrOrNull(json['message']),
      maxUses: toInt(json['max_uses']),
      usedCount: toInt(json['used_count']) ?? 0,
      expiresAt: toStrOrNull(json['expires_at']),
      createdAt: toStr(json['created_at']),
      group: json['group'] is Map<String, dynamic>
          ? json['group'] as Map<String, dynamic>
          : null,
      inviter: V2PublicUser.fromJson(toMap(json['inviter'])),
      invitee: json['invitee'] is Map<String, dynamic>
          ? V2PublicUser.fromJson(json['invitee'] as Map<String, dynamic>)
          : null,
      isValid: toBool(json['is_valid']),
    );
  }
}

/// 群内帖子实体模型，支持纯文本、Markdown 正文、多图媒体、内嵌投票及置顶/公告标记。
class V2GroupPost {
  /// 构造群内帖子实体。
  V2GroupPost({
    required this.postId,
    required this.groupId,
    this.groupName,
    required this.author,
    required this.content,
    required this.mediaUrls,
    required this.isPinned,
    required this.isAnnouncement,
    required this.likesCount,
    required this.commentsCount,
    required this.viewsCount,
    required this.isLikedByMe,
    this.poll,
    this.markdown,
    required this.createdAt,
    required this.updatedAt,
  });

  final int postId;
  final int groupId;
  final String? groupName;
  final V2PublicUser author;
  final String content;
  final List<String> mediaUrls;
  final bool isPinned;
  final bool isAnnouncement;
  final int likesCount;
  final int commentsCount;
  final int viewsCount;
  final bool isLikedByMe;
  final V2PostPoll? poll;
  final String? markdown;
  final String createdAt;
  final String updatedAt;

  /// 从群内帖子或聚合动态 JSON 解析帖子实体。
  factory V2GroupPost.fromJson(Map<String, dynamic> json) {
    return V2GroupPost(
      postId: toInt(json['post_id']) ?? 0,
      groupId: toInt(json['group_id']) ?? 0,
      groupName: toStrOrNull(json['group_name']),
      author: V2PublicUser.fromJson(toMap(json['author'])),
      content: toStr(json['content']),
      mediaUrls: toList(json['media_urls'], (e) => toStr(e)),
      isPinned: toBool(json['is_pinned']),
      isAnnouncement: toBool(json['is_announcement']),
      likesCount: toInt(json['likes_count']) ?? 0,
      commentsCount: toInt(json['comments_count']) ?? 0,
      viewsCount: toInt(json['views_count']) ?? 0,
      isLikedByMe: toBool(json['is_liked_by_me']),
      poll: V2PostPoll.optional(json['poll']),
      markdown: readPostMarkdown(json['markdown']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }

  /// 生成更新了置顶、公告或互动计数后的帖子副本，供前端乐观/回执更新列表项。
  V2GroupPost copyWith({
    bool? isPinned,
    bool? isAnnouncement,
    int? likesCount,
    int? commentsCount,
    int? viewsCount,
    bool? isLikedByMe,
  }) {
    return V2GroupPost(
      postId: postId,
      groupId: groupId,
      groupName: groupName,
      author: author,
      content: content,
      mediaUrls: mediaUrls,
      isPinned: isPinned ?? this.isPinned,
      isAnnouncement: isAnnouncement ?? this.isAnnouncement,
      likesCount: likesCount ?? this.likesCount,
      commentsCount: commentsCount ?? this.commentsCount,
      viewsCount: viewsCount ?? this.viewsCount,
      isLikedByMe: isLikedByMe ?? this.isLikedByMe,
      poll: poll,
      markdown: markdown,
      createdAt: createdAt,
      updatedAt: updatedAt,
    );
  }
}

/// 群内帖子评论模型，支持两级回复上下文（`parentCommentId` / `replyToUser`）与删除权限标识。
class V2GroupComment {
  /// 构造群内帖子评论实体。
  V2GroupComment({
    required this.commentId,
    required this.postId,
    required this.author,
    this.parentCommentId,
    this.replyToUser,
    required this.content,
    required this.likesCount,
    required this.isLikedByMe,
    required this.canDeleteByMe,
    required this.createdAt,
    required this.updatedAt,
  });

  final int commentId;
  final int postId;
  final V2PublicUser author;
  final int? parentCommentId;
  final V2PublicUser? replyToUser;
  final String content;
  final int likesCount;
  final bool isLikedByMe;
  final bool canDeleteByMe;
  final String createdAt;
  final String updatedAt;

  /// 从评论列表或发评响应 JSON 解析评论实体。
  factory V2GroupComment.fromJson(Map<String, dynamic> json) {
    return V2GroupComment(
      commentId: toInt(json['comment_id']) ?? 0,
      postId: toInt(json['post_id']) ?? 0,
      author: V2PublicUser.fromJson(toMap(json['author'])),
      parentCommentId: toInt(json['parent_comment_id']),
      replyToUser: json['reply_to_user'] is Map<String, dynamic>
          ? V2PublicUser.fromJson(json['reply_to_user'] as Map<String, dynamic>)
          : null,
      content: toStr(json['content']),
      likesCount: toInt(json['likes_count']) ?? 0,
      isLikedByMe: toBool(json['is_liked_by_me']),
      canDeleteByMe: toBool(json['can_delete_by_me']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }

  /// 生成更新了点赞状态与计数后的评论副本。
  V2GroupComment copyWith({int? likesCount, bool? isLikedByMe}) {
    return V2GroupComment(
      commentId: commentId,
      postId: postId,
      author: author,
      parentCommentId: parentCommentId,
      replyToUser: replyToUser,
      content: content,
      likesCount: likesCount ?? this.likesCount,
      isLikedByMe: isLikedByMe ?? this.isLikedByMe,
      canDeleteByMe: canDeleteByMe,
      createdAt: createdAt,
      updatedAt: updatedAt,
    );
  }
}
