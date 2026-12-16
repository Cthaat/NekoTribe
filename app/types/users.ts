/**
 * 用户资料、社交关系、个人数据分析及用户检索的前端视图模型与表单契约。
 * 区分对外可见的 `PublicUserVM` 与仅本人可见的 `CurrentUserVM`，供个人主页、关注列表、用户搜索及设置页使用。
 */
import type { PageViewModel } from './posts';
import type { V2ProfileVisibility } from './v2';

/** 当前登录用户与目标用户之间的双向关系快照（自己、已关注、已被拉黑、正在拉黑等）。 */
export interface UserRelationshipVM {
  isSelf: boolean;
  isFollowing: boolean;
  isBlocked: boolean;
  isBlocking: boolean;
  relation: string;
}

/** 公开用户视图模型，用于个人主页展示、关注/粉丝列表与搜索结果卡片。 */
export interface PublicUserVM {
  id: number;
  username: string;
  name: string;
  avatarUrl: string;
  bio: string;
  location: string;
  website: string;
  verified: boolean;
  followersCount: number;
  followingCount: number;
  postsCount: number;
  likesCount: number;
  relationship: UserRelationshipVM;
  onlineStatus: 'online' | 'offline' | 'hidden';
  lastSeenAt: string | null;
}

/** 当前登录用户完整视图模型，在公开资料基础上补充邮箱、手机号、激活状态等私有账户字段。 */
export interface CurrentUserVM extends PublicUserVM {
  email: string;
  phone: string;
  birthDate: string | null;
  emailVerifiedAt: string | null;
  active: boolean;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/** 用户账号维度的累计内容产出与互动汇总分析指标。 */
export interface UserAnalyticsVM {
  userId: number;
  totalPosts: number;
  postsThisWeek: number;
  postsThisMonth: number;
  totalLikesReceived: number;
  avgLikesPerPost: number;
  totalLikesGiven: number;
  totalCommentsMade: number;
  engagementScore: number;
}

/** 用户按自然日聚合的互动趋势分析数据点（用于折线/柱状图展示）。 */
export interface UserDailyAnalyticsVM {
  day: string;
  postsCount: number;
  likesReceived: number;
  commentsReceived: number;
  retweetsReceived: number;
  likesGiven: number;
  commentsMade: number;
  engagementScore: number;
}

/** 关注/取消关注接口返回的最新关系与目标用户粉丝数。 */
export interface FollowUserVM {
  targetUserId: number;
  relationship: string;
  followersCount: number;
}

/** 上传或更换头像成功后返回的公开 URL 与媒体资产 ID。 */
export interface AvatarVM {
  avatarUrl: string;
  avatarMediaId: number;
}

/** 换绑邮箱提交表单，需携带新邮箱对应的 OTP 校验回执与验证码。 */
export interface ChangeEmailFormVM {
  newEmail: string;
  verificationId: string;
  code: string;
}

/** 换绑邮箱成功后的最新邮箱与认证时间。 */
export interface ChangeEmailVM {
  email: string;
  emailVerifiedAt: string;
}

/** 编辑个人公开/基础资料的局部更新表单；`birthDate` 传 null 表示清空生日。 */
export interface UpdateUserProfileFormVM {
  displayName?: string;
  bio?: string;
  location?: string;
  website?: string;
  birthDate?: string | null;
  phone?: string;
}

/** 基础用户偏好设置视图模型（不含 AI 情感扩展字段的安全/隐私/通知配置）。 */
export interface UserSettingsVM {
  userId: number;
  twoFactorEnabled: boolean;
  loginAlerts: boolean;
  profileVisibility: string;
  showOnlineStatus: boolean;
  allowDmFromStrangers: boolean;
  pushNotificationEnabled: boolean;
  emailNotificationEnabled: boolean;
  updatedAt: string;
}

/** 用户搜索接口查询参数，支持关键词、认证筛选、排序方式与分页。 */
export interface UserSearchRequestVM {
  q?: string;
  verified?: boolean;
  sort?: 'popular' | 'newest' | 'oldest' | 'followers';
  page?: number;
  pageSize?: number;
}

/** 关注/粉丝/拉黑关系列表的通用分页请求参数。 */
export interface UserRelationshipListRequestVM {
  page?: number;
  pageSize?: number;
}

/** 更新基础用户设置的局部表单载荷。 */
export interface UpdateUserSettingsFormVM {
  twoFactorEnabled?: boolean;
  loginAlerts?: boolean;
  profileVisibility?: V2ProfileVisibility;
  showOnlineStatus?: boolean;
  allowDmFromStrangers?: boolean;
  pushNotificationEnabled?: boolean;
  emailNotificationEnabled?: boolean;
}

/** 用户搜索分页结果别名。 */
export type UserSearchPageVM = PageViewModel<PublicUserVM>;
/** 关注/粉丝/黑名单关系列表分页结果别名。 */
export type UserRelationshipPageVM =
  PageViewModel<PublicUserVM>;
