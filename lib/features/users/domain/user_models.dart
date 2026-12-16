// 用户域核心数据模型集合（领域层），并重导出 `user_settings.dart`。
// 包含社交关系快照（`V2Relationship`）、公开与当前登录用户资料（`V2PublicUser` / `V2SelfUser`）、
// 汇总及每日互动分析（`V2UserAnalytics` / `V2UserDailyAnalytics`）、头像回执、登录会话与账号合规声明模型。

import '../../../core/utils/json_utils.dart';
export 'user_settings.dart';

/// 当前登录用户与目标用户之间的社交关系快照（关注、双向拉黑与综合关系标签）。
class V2Relationship {
  V2Relationship({
    required this.isSelf,
    required this.isFollowing,
    required this.isBlocked,
    required this.isBlocking,
    required this.relation,
  });

  final bool isSelf;
  final bool isFollowing;

  /// 当前用户是否被目标用户拉黑。
  final bool isBlocked;

  /// 当前用户是否已拉黑目标用户。
  final bool isBlocking;

  /// 关系语义标签（如 `stranger`、`following`、`mutual`）。
  final String relation;

  factory V2Relationship.fromJson(Map<String, dynamic> json) {
    return V2Relationship(
      isSelf: toBool(json['is_self']),
      isFollowing: toBool(json['is_following']),
      isBlocked: toBool(json['is_blocked']),
      isBlocking: toBool(json['is_blocking']),
      relation: toStr(json['relation'], defaultValue: 'stranger'),
    );
  }

  /// 解析关注/取关接口精简响应，兼容服务端只返回 `relationship` 字符串或 `is_following` 布尔值的场景。
  factory V2Relationship.fromFollowJson(Map<String, dynamic> json) {
    final relation = toStrOrNull(json['relationship']);
    final isFollowing = toBool(json['is_following']) || relation == 'following';
    return V2Relationship(
      isSelf: false,
      isFollowing: isFollowing,
      isBlocked: false,
      isBlocking: false,
      relation: relation ?? (isFollowing ? 'following' : 'stranger'),
    );
  }

  /// 构造默认陌生人关系，用于游客态或接口省略 `relationship` 字段时的安全兜底。
  static V2Relationship empty() => V2Relationship(
    isSelf: false,
    isFollowing: false,
    isBlocked: false,
    isBlocking: false,
    relation: 'stranger',
  );
}

/// 对外可见的公开用户资料模型（广泛用于主页、搜索、粉丝/关注/黑名单/屏蔽列表）。
class V2PublicUser {
  V2PublicUser({
    required this.userId,
    required this.username,
    required this.displayName,
    required this.avatarUrl,
    required this.bio,
    required this.location,
    required this.website,
    required this.isVerified,
    required this.followersCount,
    required this.followingCount,
    required this.postsCount,
    required this.likesCount,
    required this.relationship,
    required this.onlineStatus,
    this.lastSeenAt,
    this.muteExpiresAt,
  });

  final int userId;
  final String username;
  final String displayName;
  final String avatarUrl;
  final String bio;
  final String location;
  final String website;
  final int isVerified;
  final int followersCount;
  final int followingCount;
  final int postsCount;
  final int likesCount;
  final V2Relationship relationship;
  final String onlineStatus;
  final String? lastSeenAt;

  /// 仅在“屏蔽列表”响应中存在，表示临时屏蔽的到期时间（永久屏蔽时为 `null`）。
  final String? muteExpiresAt;

  /// 是否已通过官方认证（后端使用整数 `1` 表示已认证）。
  bool get verified => isVerified == 1;

  factory V2PublicUser.fromJson(Map<String, dynamic> json) {
    return V2PublicUser(
      userId: toInt(json['user_id']) ?? 0,
      username: toStr(json['username']),
      displayName: toStr(json['display_name']),
      avatarUrl: toStr(json['avatar_url']),
      bio: toStr(json['bio']),
      location: toStr(json['location']),
      website: toStr(json['website']),
      isVerified: toInt(json['is_verified']) ?? 0,
      followersCount: toInt(json['followers_count']) ?? 0,
      followingCount: toInt(json['following_count']) ?? 0,
      postsCount: toInt(json['posts_count']) ?? 0,
      likesCount: toInt(json['likes_count']) ?? 0,
      relationship: json['relationship'] is Map<String, dynamic>
          ? V2Relationship.fromJson(
              json['relationship'] as Map<String, dynamic>,
            )
          : V2Relationship.empty(),
      onlineStatus: toStr(json['online_status'], defaultValue: 'offline'),
      lastSeenAt: toStrOrNull(json['last_seen_at']),
      muteExpiresAt: toStrOrNull(json['expires_at']),
    );
  }
}

/// 当前登录用户完整资料模型，继承 `V2PublicUser` 并补充私密联系方式、认证状态与账号生命周期时间戳。
class V2SelfUser extends V2PublicUser {
  V2SelfUser({
    required super.userId,
    required super.username,
    required super.displayName,
    required super.avatarUrl,
    required super.bio,
    required super.location,
    required super.website,
    required super.isVerified,
    required super.followersCount,
    required super.followingCount,
    required super.postsCount,
    required super.likesCount,
    required super.relationship,
    required super.onlineStatus,
    super.lastSeenAt,
    required this.email,
    required this.phone,
    required this.birthDate,
    required this.emailVerifiedAt,
    required this.isActive,
    required this.status,
    required this.createdAt,
    required this.updatedAt,
  });

  final String email;
  final String phone;
  final String? birthDate;
  final String? emailVerifiedAt;
  final int isActive;
  final String status;
  final String createdAt;
  final String updatedAt;

  factory V2SelfUser.fromJson(Map<String, dynamic> json) {
    final base = V2PublicUser.fromJson(json);
    return V2SelfUser(
      userId: base.userId,
      username: base.username,
      displayName: base.displayName,
      avatarUrl: base.avatarUrl,
      bio: base.bio,
      location: base.location,
      website: base.website,
      isVerified: base.isVerified,
      followersCount: base.followersCount,
      followingCount: base.followingCount,
      postsCount: base.postsCount,
      likesCount: base.likesCount,
      relationship: base.relationship,
      onlineStatus: base.onlineStatus,
      lastSeenAt: base.lastSeenAt,
      email: toStr(json['email']),
      phone: toStr(json['phone']),
      birthDate: toStrOrNull(json['birth_date']),
      emailVerifiedAt: toStrOrNull(json['email_verified_at']),
      isActive: toInt(json['is_active']) ?? 1,
      status: toStr(json['status'], defaultValue: 'active'),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 用户聚合维度发帖与互动分析指标（用于账号分析页顶部指标卡）。
class V2UserAnalytics {
  V2UserAnalytics({
    required this.userId,
    required this.totalPosts,
    required this.postsThisWeek,
    required this.postsThisMonth,
    required this.totalLikesReceived,
    required this.avgLikesPerPost,
    required this.totalLikesGiven,
    required this.totalCommentsMade,
    required this.engagementScore,
  });

  final int userId;
  final int totalPosts;
  final int postsThisWeek;
  final int postsThisMonth;
  final int totalLikesReceived;
  final double avgLikesPerPost;
  final int totalLikesGiven;
  final int totalCommentsMade;
  final double engagementScore;

  factory V2UserAnalytics.fromJson(Map<String, dynamic> json) {
    return V2UserAnalytics(
      userId: toInt(json['user_id']) ?? 0,
      totalPosts: toInt(json['total_posts']) ?? 0,
      postsThisWeek: toInt(json['posts_this_week']) ?? 0,
      postsThisMonth: toInt(json['posts_this_month']) ?? 0,
      totalLikesReceived: toInt(json['total_likes_received']) ?? 0,
      avgLikesPerPost: toDouble(json['avg_likes_per_post']) ?? 0,
      totalLikesGiven: toInt(json['total_likes_given']) ?? 0,
      totalCommentsMade: toInt(json['total_comments_made']) ?? 0,
      engagementScore: toDouble(json['engagement_score']) ?? 0,
    );
  }
}

/// 用户单日维度发帖与收发互动明细（用于账号分析页按天趋势条展示）。
class V2UserDailyAnalytics {
  V2UserDailyAnalytics({
    required this.day,
    required this.postsCount,
    required this.likesReceived,
    required this.commentsReceived,
    required this.retweetsReceived,
    required this.likesGiven,
    required this.commentsMade,
    required this.engagementScore,
  });

  final String day;
  final int postsCount;
  final int likesReceived;
  final int commentsReceived;
  final int retweetsReceived;
  final int likesGiven;
  final int commentsMade;
  final double engagementScore;

  /// 当日收到的总互动次数（获赞 + 获评 + 获转发）。
  int get receivedInteractions =>
      likesReceived + commentsReceived + retweetsReceived;

  /// 当日主动发出的总互动次数（点赞 + 评论）。
  int get outgoingInteractions => likesGiven + commentsMade;

  factory V2UserDailyAnalytics.fromJson(Map<String, dynamic> json) {
    return V2UserDailyAnalytics(
      day: toStr(json['day']),
      postsCount: toInt(json['posts_count']) ?? 0,
      likesReceived: toInt(json['likes_received']) ?? 0,
      commentsReceived: toInt(json['comments_received']) ?? 0,
      retweetsReceived: toInt(json['retweets_received']) ?? 0,
      likesGiven: toInt(json['likes_given']) ?? 0,
      commentsMade: toInt(json['comments_made']) ?? 0,
      engagementScore: toDouble(json['engagement_score']) ?? 0,
    );
  }
}

/// 头像上传成功后返回的资源地址与关联媒体 ID。
class V2AvatarData {
  V2AvatarData({required this.avatarUrl, this.avatarMediaId});

  final String avatarUrl;
  final int? avatarMediaId;

  factory V2AvatarData.fromJson(Map<String, dynamic> json) {
    return V2AvatarData(
      avatarUrl: toStr(json['avatar_url']),
      avatarMediaId: toInt(json['avatar_media_id']),
    );
  }
}

/// 账号活跃登录会话条目（含设备信息、IP、最近活跃时间及是否为当前会话标记）。
class V2SessionItem {
  V2SessionItem({
    required this.sessionId,
    required this.deviceInfo,
    required this.ipAddress,
    required this.lastAccessedAt,
    required this.createdAt,
    required this.isCurrent,
  });

  final String sessionId;
  final String deviceInfo;
  final String ipAddress;
  final String lastAccessedAt;
  final String createdAt;
  final bool isCurrent;

  factory V2SessionItem.fromJson(Map<String, dynamic> json) {
    return V2SessionItem(
      sessionId: toStr(json['session_id']),
      deviceInfo: toStr(json['device_info']),
      ipAddress: toStr(json['ip_address']),
      lastAccessedAt: toStr(json['last_accessed_at']),
      createdAt: toStr(json['created_at']),
      isCurrent: toBool(json['is_current']),
    );
  }
}

/// 账号合规/风控通知声明条目（支持用户确认处理或发起申诉）。
class V2AccountStatement {
  V2AccountStatement({
    required this.statementId,
    required this.type,
    required this.title,
    required this.message,
    required this.policyCode,
    required this.status,
    required this.createdAt,
    required this.updatedAt,
  });

  final int statementId;
  final String type;
  final String title;
  final String message;
  final String policyCode;
  final String status;
  final String createdAt;
  final String updatedAt;

  factory V2AccountStatement.fromJson(Map<String, dynamic> json) {
    return V2AccountStatement(
      statementId: toInt(json['statement_id']) ?? 0,
      type: toStr(json['type']),
      title: toStr(json['title']),
      message: toStr(json['message']),
      policyCode: toStr(json['policy_code']),
      status: toStr(json['status']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}
