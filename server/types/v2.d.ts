// Nuxt/Nitro 服务端 v2 API 全局 TypeScript 类型契约：
// 覆盖统一响应信封、认证与双因素验证（2FA）、用户资料与设置、媒体与帖子、内容审核与举报、
// 评论互动、数据分析、通知、群组及邀请审计、群聊频道与私信（DM）等全部业务请求与响应模型。

// 通用可空包装、JSON 原始值及递归 JSON 值类型。
type V2Nullable<T> = T | null;
type V2Primitive = string | number | boolean | null;
type V2Json =
  | V2Primitive
  | V2Json[]
  | { [key: string]: V2Json };

// 列表与游标分页统一元信息（兼容游标分页、页码分页及历史版本修订回溯）。
interface V2Meta {
  next_cursor?: string | null;
  page?: number;
  page_size?: number;
  total?: number;
  has_next?: boolean;
  limit?: number;
  next_before_revision_no?: number | null;
}

// v2 API 标准响应信封：业务码、消息、泛型数据体与可选分页元信息。
interface V2Response<T> {
  code: number;
  message: string;
  data: T;
  meta: V2Meta | null;
}

// v2 JWT 认证令牌载荷（区分 access 与 refresh 令牌，携带会话与令牌唯一标识 jti）。
interface V2AuthPayload {
  userId: number;
  userName?: string;
  sessionId?: string;
  jti?: string;
  type: 'access' | 'refresh';
  iat?: number;
  exp?: number;
}

// ==================== 用户资料与社交关系 ====================

// 当前访问者与目标用户之间的双向关系视图（关注、拉黑及汇总关系标签）。
interface V2Relationship {
  is_self: boolean;
  is_following: boolean;
  is_blocked: boolean;
  is_blocking: boolean;
  relation: string;
}

// 对外公开的用户资料视图（含统计计数、访问者关系与在线状态）。
interface V2PublicUser {
  user_id: number;
  username: string;
  display_name: string;
  avatar_url: string;
  bio: string;
  location: string;
  website: string;
  is_verified: number;
  followers_count: number;
  following_count: number;
  posts_count: number;
  likes_count: number;
  relationship: V2Relationship;
  online_status: 'online' | 'offline' | 'hidden';
  last_seen_at: string | null;
}

// 登录用户本人可见的完整账号视图（在公开资料基础上补充邮箱、手机号及账号状态）。
interface V2SelfUser extends V2PublicUser {
  email: string;
  phone: string;
  birth_date: string | null;
  email_verified_at: string | null;
  is_active: number;
  status: string;
  created_at: string;
  updated_at: string;
}

// 群组隐私级别、分类、发帖权限及成员角色枚举。
type V2GroupPrivacy = 'public' | 'private' | 'secret';

type V2GroupCategory =
  | 'tech'
  | 'game'
  | 'music'
  | 'art'
  | 'life'
  | 'study'
  | 'work'
  | 'other';

type V2GroupPostPermission =
  | 'all'
  | 'admin_only'
  | 'moderator_up';

type V2GroupRole = 'owner' | 'admin' | 'moderator' | 'member';

// ==================== 认证、OTP 校验、2FA 与会话管理 ====================

// 发送一次性验证码（注册、重置密码、换绑邮箱）请求体。
interface V2AuthOtpPayload {
  account: string;
  type: 'register' | 'password_reset' | 'change_email';
  channel: 'email' | 'sms';
}

interface V2AuthOtpData {
  account: string;
  verification_id: string;
  expires_at: string;
}

interface V2AuthOtpVerificationPayload {
  account: string;
  type: 'register' | 'password_reset' | 'change_email';
  verification_id: string;
  code: string;
}

interface V2AuthOtpVerificationData {
  account: string;
  verified: boolean;
  verified_at: string;
}

interface V2RegistrationPayload {
  email: string;
  username: string;
  password: string;
  confirm_password: string;
  display_name: string;
  bio?: string;
  location?: string;
  phone?: string;
  birth_date?: string;
  verification_id: string;
  agree_to_terms: boolean;
}

interface V2LoginPayload {
  account: string;
  password: string;
  remember_me?: boolean;
}

interface V2TokenData {
  session_id: string;
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string;
  refresh_token_expires_at: string;
}

interface V2LoginSuccessData {
  two_factor_required?: false;
  user: V2SelfUser;
  tokens: V2TokenData;
}

interface V2TwoFactorLoginChallengeData {
  two_factor_required: true;
  challenge_id: string;
  account: string;
  expires_at: string;
}

// 登录接口联合响应：未开启 2FA 时直接签发双令牌，已开启 2FA 时返回待核验的挑战 ID。
type V2LoginData =
  | V2LoginSuccessData
  | V2TwoFactorLoginChallengeData;

// 二步验证（TOTP/恢复码）登录核验、绑定初始化、确认启用与关闭载荷。
interface V2TwoFactorLoginPayload {
  challenge_id?: string;
  code: string;
}

interface V2TwoFactorSetupPayload {
  password: string;
}

interface V2TwoFactorSetupData {
  secret: string;
  otpauth_url: string;
}

interface V2TwoFactorConfirmPayload {
  code: string;
}

interface V2TwoFactorConfirmData {
  enabled: boolean;
  recovery_codes: string[];
}

interface V2TwoFactorDisablePayload {
  password: string;
  code: string;
}

interface V2TwoFactorStatusData {
  enabled: boolean;
}

// 账号注销确认请求与结果（需二次输入密码与确认口令）。
interface V2AccountDeletionPayload {
  password: string;
  confirmation: string;
}

interface V2AccountDeletionData {
  deleted: boolean;
  user_id: number;
}

interface V2PasswordResetPayload {
  email: string;
  verification_id: string;
  code: string;
  new_password: string;
}

// 活跃登录会话列表项（供多设备管理与踢出下线）。
interface V2SessionItem {
  session_id: string;
  device_info: string;
  ip_address: string;
  last_accessed_at: string;
  created_at: string;
  is_current: boolean;
}

// ==================== 用户设置、资料更新与账号合规声明 ====================

// 用户个人资料可编辑字段载荷。
interface V2UpdateUserPayload {
  display_name?: string;
  bio?: string;
  location?: string;
  website?: string;
  birth_date?: string | null;
  phone?: string;
}

interface V2ChangeEmailPayload {
  new_email: string;
  verification_id: string;
  code: string;
}

interface V2ChangeEmailData {
  email: string;
  email_verified_at: string;
}

interface V2AvatarData {
  avatar_url: string;
  avatar_media_id: number;
}

// 用户安全、隐私、通知及 AI 情感分析偏好设置。
interface V2UserSettings {
  user_id: number;
  two_factor_enabled?: boolean;
  login_alerts: boolean;
  profile_visibility: string;
  show_online_status?: boolean;
  allow_dm_from_strangers?: boolean;
  push_notification_enabled?: boolean;
  email_notification_enabled?: boolean;
  ai_sentiment_enabled?: boolean;
  ai_sentiment_model_id?: string | null;
  ai_sentiment_return_probabilities?: boolean;
  ai_sentiment_include_metadata?: boolean;
  ai_sentiment_top_k?: number;
  updated_at: string;
}

interface V2UpdateSettingsPayload {
  two_factor_enabled?: boolean;
  login_alerts?: boolean;
  profile_visibility?: 'public' | 'private';
  show_online_status?: boolean;
  allow_dm_from_strangers?: boolean;
  push_notification_enabled?: boolean;
  email_notification_enabled?: boolean;
  ai_sentiment_enabled?: boolean;
  ai_sentiment_model_id?: string | null;
  ai_sentiment_return_probabilities?: boolean;
  ai_sentiment_include_metadata?: boolean;
  ai_sentiment_top_k?: number;
}

// 账号合规声明实体及其状态更新、申诉提交契约。
interface V2AccountStatement {
  statement_id: number;
  type: string;
  title: string;
  message: string;
  policy_code: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface V2UpdateStatementPayload {
  action:
    | 'mark_read'
    | 'mark_unread'
    | 'dismiss'
    | 'resolve';
}

interface V2StatementStatusData {
  statement_id: number;
  status: string;
  updated_at: string;
}

interface V2StatementAppealPayload {
  appeal_message: string;
}

interface V2StatementAppealData {
  statement_id: number;
  status: string;
  appeal_id: number;
  appeal_status: string;
}

// ==================== 媒体资产与帖子实体 ====================

// 托管媒体资产视图（含可选 BlurHash 占位串与 thumb/medium/original 变体 URL）。
interface V2MediaAsset {
  blurhash?: string;
  variants?: { thumb:string; medium:string; original:string };
  media_id: number;
  media_type: string;
  file_name: string;
  public_url: string;
  file_size: number;
  mime_type: string;
  width: number | null;
  height: number | null;
  duration: number | null;
  thumbnail_url: string | null;
  alt_text: string | null;
  description: string | null;
  status: string;
  created_at: string;
}

// 帖子互动统计指标与当前访问者操作状态。
interface V2PostStats {
  likes_count: number;
  comments_count: number;
  replies_count: number;
  retweets_count: number;
  views_count: number;
  engagement_score: number;
}

interface V2ViewerPostState {
  is_liked: boolean;
  is_bookmarked: boolean;
  can_delete: boolean;
}

// 帖子完整聚合视图（关联作者、转发/引用/回复外键、媒体列表、标签、提及与统计状态）。
interface V2Post {
  markdown?: string;
  post_id: number;
  author: V2PublicUser;
  content: string;
  post_type: string;
  visibility: string;
  language: string;
  location: string;
  reply_to_post_id: number | null;
  repost_of_post_id: number | null;
  quoted_post_id: number | null;
  media: V2MediaAsset[];
  tags: string[];
  mentions: V2PublicUser[];
  stats: V2PostStats;
  viewer_state: V2ViewerPostState;
  created_at: string;
  updated_at: string;
}

// ==================== 内容审核、举报与风控处置 ====================

// 举报原因、审核状态、工单状态、优先级及可举报资源类型枚举。
type V2ModerationReportReason =
  | 'spam'
  | 'harassment'
  | 'hate'
  | 'violence'
  | 'adult'
  | 'misinformation'
  | 'copyright'
  | 'other';

type V2ModerationStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'flagged'
  | 'removed'
  | 'restored';

type V2ModerationReportStatus =
  | 'pending'
  | 'in_review'
  | 'resolved'
  | 'dismissed';

type V2ModerationPriority =
  | 'low'
  | 'normal'
  | 'high'
  | 'urgent';

type V2ModerationTargetType =
  | 'post'
  | 'comment'
  | 'user'
  | 'group_post'
  | 'group_comment';

// 单条用户举报记录实体。
interface V2ModerationReport {
  report_id: number;
  target_type: V2ModerationTargetType;
  target_id: number;
  reporter: V2PublicUser | null;
  reason: V2ModerationReportReason;
  description: string;
  evidence_url: string | null;
  status: V2ModerationReportStatus;
  priority: V2ModerationPriority;
  handled_by: V2PublicUser | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

// 审核队列中的待审/已审帖子聚合工单项（汇总举报次数、原因与原始举报明细）。
interface V2ModerationContentItem {
  case_id: number;
  post_id: number;
  content: string;
  author: V2PublicUser;
  media: V2MediaAsset[];
  report_count: number;
  report_reasons: V2ModerationReportReason[];
  reports: V2ModerationReport[];
  status: V2ModerationStatus;
  priority: V2ModerationPriority;
  assigned_to: V2PublicUser | null;
  created_at: string;
  updated_at: string;
  reported_at: string;
  likes_count: number;
  retweets_count: number;
  replies_count: number;
}

// 审核后台仪表盘汇总指标与审核处置载荷。
interface V2ModerationStats {
  pending: number;
  approved: number;
  rejected: number;
  flagged: number;
  today_processed: number;
  avg_process_minutes: number;
  open_reports: number;
  appeal_success_rate: number;
}

interface V2ModerationActionPayload {
  action:
    | 'approve'
    | 'reject'
    | 'flag'
    | 'remove'
    | 'restore'
    | 'claim'
    | 'release';
  note?: string;
  reason?: string;
  duration_hours?: number;
}

// 审核视角的用户管理列表项与封禁/禁言处置载荷。
interface V2ModerationUserItem {
  user_id: number;
  username: string;
  display_name: string;
  avatar_url: string;
  email: string;
  status: string;
  is_active: number;
  is_verified: number;
  followers_count: number;
  posts_count: number;
  likes_count: number;
  report_count: number;
  active_restriction: string | null;
  restriction_until: string | null;
  created_at: string;
  updated_at: string;
}

interface V2ModerationUserActionPayload {
  action: 'ban' | 'unban' | 'mute' | 'unmute' | 'note';
  reason?: string;
  note?: string;
  duration_hours?: number;
}

// 审核系统动态配置项、批量保存载荷与用户端提交举报载荷。
interface V2ModerationSetting {
  key: string;
  value: string;
  value_type: 'boolean' | 'number' | 'string';
  label: string;
  description: string;
  updated_at: string;
}

interface V2ModerationSettingsPayload {
  settings: Array<{
    key: string;
    value: string;
  }>;
}

interface V2CreateReportPayload {
  target_type: V2ModerationTargetType;
  target_id: number;
  reason: V2ModerationReportReason;
  description?: string;
  evidence_url?: string;
  priority?: V2ModerationPriority;
}

// ==================== 发帖、转发、点赞收藏与评论 ====================

// 发布帖子请求载荷（支持纯文本/Markdown、投票、可见性范围、媒体 ID 及回复/转发/引用关联）。
interface V2CreatePostPayload {
  markdown?: string;
  poll?: import('../../app/types/v2').V2CreatePostPoll;
  content?: string;
  visibility?:
    | 'public'
    | 'followers'
    | 'mentioned'
    | 'private';
  media_ids?: number[];
  tag_names?: string[];
  mention_user_ids?: number[];
  reply_to_post_id?: number | null;
  repost_of_post_id?: number | null;
  quoted_post_id?: number | null;
  location?: string;
}

interface V2RetweetPayload {
  content?: string;
  visibility?:
    | 'public'
    | 'followers'
    | 'mentioned'
    | 'private';
}

interface V2LikePostData {
  post_id: number;
  is_liked: boolean;
  likes_count: number;
}

interface V2BookmarkPostData {
  post_id: number;
  is_bookmarked: boolean;
}

// 帖子评论实体（支持嵌套父评论与根评论索引）及创建/点赞契约。
interface V2CommentStats {
  likes_count: number;
  replies_count: number;
}

interface V2CommentViewerState {
  is_liked: boolean;
  can_delete: boolean;
}

interface V2Comment {
  comment_id: number;
  post_id: number;
  author: V2PublicUser;
  parent_comment_id: number | null;
  root_comment_id: number | null;
  content: string;
  stats: V2CommentStats;
  viewer_state: V2CommentViewerState;
  created_at: string;
  updated_at: string;
}

interface V2CreateCommentPayload {
  content: string;
  parent_comment_id?: number | null;
}

interface V2LikeCommentData {
  comment_id: number;
  is_liked: boolean;
  likes_count: number;
}

// ==================== 数据分析与推荐反馈 ====================

// 用户维度互动分析、按日趋势及单帖/标签效果统计模型。
interface V2UserAnalytics {
  user_id: number;
  total_posts: number;
  posts_this_week: number;
  posts_this_month: number;
  total_likes_received: number;
  avg_likes_per_post: number;
  total_likes_given: number;
  total_comments_made: number;
  engagement_score: number;
}

interface V2UserDailyAnalytics {
  day: string;
  posts_count: number;
  likes_received: number;
  comments_received: number;
  retweets_received: number;
  likes_given: number;
  comments_made: number;
  engagement_score: number;
}

interface V2PostAnalytics {
  post_id: number;
  views_count: number;
  likes_count: number;
  comments_count: number;
  replies_count: number;
  retweets_count: number;
  engagement_score: number;
  like_rate: number;
}

interface V2TagItem {
  tag_id: number;
  name: string;
  usage_count: number;
  trending_score: number;
  is_trending: number;
  updated_at: string;
}

interface V2TagAnalytics {
  name: string;
  total_posts: number;
  total_authors: number;
  total_views: number;
  total_likes: number;
  engagement_score: number;
}

// 推荐流负反馈/互动反馈上报载荷与确认响应。
interface V2RecommendationFeedbackPayload {
  resource_type: 'post' | 'user' | 'group' | 'tag';
  resource_id: number;
  action: string;
  reason?: string;
}

interface V2RecommendationFeedbackData {
  accepted: boolean;
}

// ==================== 站内通知 ====================

// 站内通知实体及单条/批量已读状态变更契约。
interface V2Notification {
  notification_id: number;
  type: string;
  title: string;
  message: string;
  resource_type: string | null;
  resource_id: number | null;
  priority: string;
  is_read: number;
  read_at: string | null;
  deleted_at: string | null;
  actor: V2PublicUser | null;
  metadata: V2Json | null;
  created_at: string;
}

interface V2NotificationReadPayload {
  is_read: boolean;
}

interface V2NotificationBatchReadPayload {
  notification_ids?: number[];
  is_read: boolean;
}

interface V2NotificationReadData {
  notification_id: number;
  is_read: number;
  read_at: string | null;
}

interface V2NotificationBatchReadData {
  updated_count: number;
}

// ==================== 群组、成员、群帖、邀请与审计 ====================

// 当前访问者在指定群组中的成员身份与角色快照。
interface V2GroupMembership {
  is_member: boolean;
  role: V2GroupRole | null;
  status: string | null;
  joined_at: string | null;
}

// 群组完整实体及其创建、编辑、入群申请载荷。
interface V2Group {
  group_id: number;
  name: string;
  slug: string;
  description: string;
  avatar_url: string | null;
  cover_url: string | null;
  category: V2GroupCategory | null;
  tags: string[];
  owner: V2PublicUser;
  privacy: V2GroupPrivacy;
  privacy_desc: string;
  join_approval: boolean;
  post_permission: V2GroupPostPermission;
  member_count: number;
  post_count: number;
  is_active: number;
  membership: V2GroupMembership;
  created_at: string;
  updated_at: string;
}

interface V2CreateGroupPayload {
  name: string;
  description?: string;
  avatar_url?: string | null;
  cover_url?: string | null;
  category?: V2GroupCategory | null;
  tags?: string[];
  privacy?: V2GroupPrivacy;
  join_approval?: boolean;
  post_permission?: V2GroupPostPermission;
}

interface V2UpdateGroupPayload {
  name?: string;
  description?: string;
  avatar_url?: string | null;
  cover_url?: string | null;
  category?: V2GroupCategory | null;
  tags?: string[];
  privacy?: V2GroupPrivacy;
  join_approval?: boolean;
  post_permission?: V2GroupPostPermission;
}

interface V2JoinGroupPayload {
  invite_code?: string;
}

// 群组成员详情（含禁言截止时间与群内昵称）及状态更新结果。
interface V2GroupMember {
  member_id: number;
  user: V2PublicUser;
  role: V2GroupRole;
  role_desc: string;
  status: string;
  nickname: string | null;
  mute_until: string | null;
  joined_at: string;
}

interface V2GroupMemberStatusData {
  member_id?: number;
  user_id?: number;
  status?: string;
  role?: V2GroupRole;
  mute_until?: string | null;
}

// 群组帖子、群帖评论及评论点赞模型。
interface V2GroupPost {
  markdown?: string;
  post_id: number;
  group_id: number;
  author: V2PublicUser;
  content: string;
  media_urls: string[];
  is_pinned: boolean;
  is_announcement: boolean;
  likes_count: number;
  comments_count: number;
  views_count: number;
  is_liked_by_me: boolean;
  created_at: string;
  updated_at: string;
}

interface V2CreateGroupPostPayload {
  is_announcement?: boolean;
  content: string;
  media_urls?: string[];
}

interface V2GroupComment {
  comment_id: number;
  post_id: number;
  author: V2PublicUser;
  parent_comment_id: number | null;
  reply_to_user: V2PublicUser | null;
  content: string;
  likes_count: number;
  is_liked_by_me: boolean;
  can_delete_by_me: boolean;
  created_at: string;
  updated_at: string;
}

interface V2CreateGroupCommentPayload {
  content: string;
  parent_comment_id?: number | null;
  reply_to_user_id?: number | null;
}

interface V2GroupCommentLikeData {
  comment_id: number;
  is_liked: boolean;
  likes_count: number;
}

// 群组邀请（定向邀请/邀请码）、核验、应答、通知开关与管理员审计日志模型。
interface V2CreateGroupInvitePayload {
  invitee_id?: number | null;
  max_uses?: number;
  expire_hours?: number;
  message?: string;
}

interface V2GroupInvite {
  invite_id: number;
  invite_code: string | null;
  status: string;
  message: string | null;
  max_uses: number | null;
  used_count: number;
  expires_at: string | null;
  created_at: string;
  group: {
    group_id: number;
    name: string;
    slug: string;
    description: string;
    avatar_url: string | null;
    privacy: V2GroupPrivacy;
    member_count: number;
  } | null;
  inviter: V2PublicUser;
  invitee: V2PublicUser | null;
  is_valid: boolean;
}

interface V2CreateGroupInviteData {
  invite_id: number;
  invite_code: string | null;
  invite_url: string | null;
  expires_at: string | null;
}

interface V2InviteCodeData {
  is_valid: boolean;
  group: V2Group;
  inviter: V2PublicUser;
  message: string | null;
}

interface V2InviteResponsePayload {
  accept: boolean;
}

interface V2InviteResponseData {
  invite_id: number;
  status: string;
  group_id: number;
}

interface V2GroupNotificationPreference {
  user_id: number;
  group_id: number;
  is_enabled: boolean;
  updated_at: string;
}

interface V2GroupAuditLog {
  log_id: number;
  group_id: number;
  actor_id: number;
  actor: V2PublicUser | null;
  target_user_id: number | null;
  target_user: V2PublicUser | null;
  target_post_id: number | null;
  target_comment_id: number | null;
  action: string;
  details: V2Json | null;
  ip_address: string | null;
  created_at: string;
}

// ==================== 群聊频道与实时消息 ====================

// 群聊频道类型（文字、公告、语音、视频）及左侧群聊导航聚合项。
type V2ChatChannelType =
  | 'text'
  | 'announcement'
  | 'voice'
  | 'video';

interface V2ChatGroup {
  group_id: number;
  name: string;
  avatar_url: string | null;
  member_count: number;
  channel_count: number;
  unread_count: number;
  membership: V2GroupMembership & {
    can_manage: boolean;
  };
}

// 群聊频道详情（含静音状态、未读数、末条消息摘要与管理权限）及成员在线视图。
interface V2ChatChannelLastMessage {
  message_id: number;
  content: string;
  author_name: string;
  created_at: string;
}

interface V2ChatChannel {
  channel_id: number;
  group_id: number;
  name: string;
  type: V2ChatChannelType;
  category: string;
  position: number;
  is_private: boolean;
  is_muted_by_me: boolean;
  unread_count: number;
  last_message: V2ChatChannelLastMessage | null;
  created_at: string;
  updated_at: string;
  can_manage: boolean;
}

interface V2ChatMember {
  user_id: number;
  username: string;
  display_name: string;
  avatar_url: string | null;
  role: V2GroupRole;
  status: string;
  online_status: 'online' | 'offline' | 'hidden';
  last_seen_at: string | null;
}

// 群聊消息实体（含表情回应汇总、回复引用、附件媒体、置顶与软删状态）及读写操作载荷。
interface V2ChatReactionSummary {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
}

interface V2ChatMessageReply {
  message_id: number;
  content: string;
  author_name: string;
}

interface V2ChatMessage {
  message_id: number;
  channel_id: number;
  group_id: number;
  message_type: 'text' | 'system';
  content: string;
  author: V2PublicUser;
  reply_to: V2ChatMessageReply | null;
  media: V2MediaAsset[];
  reactions: V2ChatReactionSummary[];
  is_pinned: boolean;
  is_deleted: boolean;
  can_delete: boolean;
  can_pin: boolean;
  created_at: string;
  updated_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

interface V2CreateChatChannelPayload {
  name: string;
  type?: V2ChatChannelType;
  category?: string;
  is_private?: boolean;
}

interface V2UpdateChatChannelPayload {
  name?: string;
  category?: string;
  is_private?: boolean;
}

interface V2CreateChatMessagePayload {
  content?: string;
  reply_to_message_id?: number | null;
  media_ids?: number[];
}

interface V2UpdateChatMessagePayload {
  content: string;
}

interface V2ChatReactionPayload {
  emoji: string;
}

interface V2ChatMessagePinPayload {
  is_pinned: boolean;
}

// 频道已读游标同步与免打扰切换响应。
interface V2ChatReadStatusData {
  channel_id: number;
  last_read_message_id: number | null;
  unread_count: number;
}

interface V2ChatChannelMuteData {
  channel_id: number;
  is_muted: boolean;
}

// ==================== 私信会话（DM） ====================

// 一对一私信会话列表项、私信消息实体及发起会话/发送私信请求载荷。
interface V2DirectLastMessage {
  message_id: number;
  content: string;
  author_name: string;
  created_at: string;
}

interface V2DirectConversation {
  conversation_id: number;
  participant: V2PublicUser;
  unread_count: number;
  last_message: V2DirectLastMessage | null;
  created_at: string;
  updated_at: string;
}

interface V2DirectMessage {
  message_id: number;
  conversation_id: number;
  content: string;
  author: V2PublicUser;
  is_deleted: boolean;
  can_delete: boolean;
  created_at: string;
  updated_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

interface V2CreateDirectConversationPayload {
  target_user_id: number;
}

interface V2CreateDirectMessagePayload {
  content: string;
}
