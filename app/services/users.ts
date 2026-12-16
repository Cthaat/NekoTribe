/**
 * 用户资料、关注关系、用户搜索推荐及创作者数据分析的前端服务层。
 *
 * 职责与核心流程：
 * - 衔接 `api/v2/users` 接口层，对外暴露统一的 `PublicUserVM`/`CurrentUserVM` 及关系与分析视图模型；
 * - 导出 `mapPublicUser` 与 `mapCurrentUser` 供 `services/auth.ts` 等模块复用，保证登录态与个人主页数据结构一致；
 * - 负责头像 URL 规范化、整型状态位布尔化以及分页元信息包装。
 */
import {
  v2ChangeEmail as apiChangeEmail,
  v2FollowUser as apiFollowUser,
  v2GetMe as apiGetMe,
  v2GetUserAnalytics as apiGetUserAnalytics,
  v2GetUserDailyAnalytics as apiGetUserDailyAnalytics,
  v2GetUserById as apiGetUserById,
  v2ListUserFollowers as apiListUserFollowers,
  v2ListUserFollowing as apiListUserFollowing,
  v2PatchMe as apiPatchMe,
  v2RecommendedUsers as apiRecommendedUsers,
  v2SearchUsers as apiSearchUsers,
  v2UnfollowUser as apiUnfollowUser,
  v2UpdateAvatar as apiUpdateAvatar
} from '@/api/v2/users';
import type {
  V2ApiMeta,
  V2AvatarData,
  V2ChangeEmailData,
  V2ChangeEmailPayload,
  V2FollowUserData,
  V2PagedResult,
  V2PublicUser,
  V2SelfUser,
  V2UpdateUserPayload,
  V2UserAnalytics,
  V2UserDailyAnalytics
} from '@/types/v2';
import type {
  AvatarVM,
  ChangeEmailFormVM,
  ChangeEmailVM,
  CurrentUserVM,
  FollowUserVM,
  PublicUserVM,
  UpdateUserProfileFormVM,
  UserAnalyticsVM,
  UserDailyAnalyticsVM,
  UserRelationshipListRequestVM,
  UserRelationshipPageVM,
  UserSearchRequestVM,
  UserSearchPageVM
} from '@/types/users';
import type { PageViewModel } from '@/types/posts';
import { normalizeAvatarUrl } from '@/utils/assets';

/** 将 v2 分页结果与已映射列表合并为通用 `PageViewModel`。 */
function mapPageMeta<TDto, TViewModel>(
  result: V2PagedResult<TDto>,
  items: TViewModel[]
): PageViewModel<TViewModel> {
  const meta: V2ApiMeta | null = result.meta;
  return {
    items,
    total: meta?.total ?? items.length,
    page: meta?.page ?? 1,
    pageSize: meta?.page_size ?? items.length,
    hasNext: meta?.has_next ?? false
  };
}

/** 将公开用户 DTO 映射为前端 `PublicUserVM`（含头像地址规范化、认证标记与双向关注/拉黑关系）。 */
export function mapPublicUser(dto: V2PublicUser): PublicUserVM {
  return {
    id: dto.user_id,
    username: dto.username,
    name: dto.display_name,
    avatarUrl: normalizeAvatarUrl(dto.avatar_url),
    bio: dto.bio,
    location: dto.location,
    website: dto.website,
    verified: dto.is_verified === 1,
    followersCount: dto.followers_count,
    followingCount: dto.following_count,
    postsCount: dto.posts_count,
    likesCount: dto.likes_count,
    relationship: {
      isSelf: dto.relationship.is_self,
      isFollowing: dto.relationship.is_following,
      isBlocked: dto.relationship.is_blocked,
      isBlocking: dto.relationship.is_blocking,
      relation: dto.relationship.relation
    },
    onlineStatus: dto.online_status,
    lastSeenAt: dto.last_seen_at
  };
}

/** 在公开用户字段基础上扩展邮箱、手机号、生日与账号状态，映射为当前登录用户的 `CurrentUserVM`。 */
export function mapCurrentUser(dto: V2SelfUser): CurrentUserVM {
  return {
    ...mapPublicUser(dto),
    email: dto.email,
    phone: dto.phone,
    birthDate: dto.birth_date,
    emailVerifiedAt: dto.email_verified_at,
    active: dto.is_active === 1,
    status: dto.status,
    createdAt: dto.created_at,
    updatedAt: dto.updated_at
  };
}

/** 映射用户创作者总览数据指标（发帖趋势、获赞、互动分等）。 */
function mapAnalytics(dto: V2UserAnalytics): UserAnalyticsVM {
  return {
    userId: dto.user_id,
    totalPosts: dto.total_posts,
    postsThisWeek: dto.posts_this_week,
    postsThisMonth: dto.posts_this_month,
    totalLikesReceived: dto.total_likes_received,
    avgLikesPerPost: dto.avg_likes_per_post,
    totalLikesGiven: dto.total_likes_given,
    totalCommentsMade: dto.total_comments_made,
    engagementScore: dto.engagement_score
  };
}

/** 映射用户按日聚合的创作者活跃与互动趋势单日数据点。 */
function mapDailyAnalytics(
  dto: V2UserDailyAnalytics
): UserDailyAnalyticsVM {
  return {
    day: dto.day,
    postsCount: dto.posts_count,
    likesReceived: dto.likes_received,
    commentsReceived: dto.comments_received,
    retweetsReceived: dto.retweets_received,
    likesGiven: dto.likes_given,
    commentsMade: dto.comments_made,
    engagementScore: dto.engagement_score
  };
}

/** 映射关注或取关操作返回的最新关系状态与粉丝数。 */
function mapFollowResult(dto: V2FollowUserData): FollowUserVM {
  return {
    targetUserId: dto.target_user_id,
    relationship: dto.relationship,
    followersCount: dto.followers_count
  };
}

/** 映射头像上传成功后的规范化头像地址与关联媒体 ID。 */
function mapAvatar(dto: V2AvatarData): AvatarVM {
  return {
    avatarUrl: normalizeAvatarUrl(dto.avatar_url),
    avatarMediaId: dto.avatar_media_id
  };
}

/** 将更换邮箱表单映射为 v2 邮箱变更请求载荷。 */
function mapChangeEmailForm(
  form: ChangeEmailFormVM
): V2ChangeEmailPayload {
  return {
    new_email: form.newEmail,
    verification_id: form.verificationId,
    code: form.code
  };
}

/** 映射更换邮箱成功后的新邮箱地址与验证时间。 */
function mapChangeEmail(dto: V2ChangeEmailData): ChangeEmailVM {
  return {
    email: dto.email,
    emailVerifiedAt: dto.email_verified_at
  };
}

/** 将个人资料编辑表单映射为 v2 局部更新载荷。 */
function mapUpdateProfileForm(
  form: UpdateUserProfileFormVM
): V2UpdateUserPayload {
  return {
    display_name: form.displayName,
    bio: form.bio,
    location: form.location,
    website: form.website,
    birth_date: form.birthDate,
    phone: form.phone
  };
}

/** 获取当前已登录用户的完整个人档案信息。 */
export async function v2GetMe(): Promise<CurrentUserVM> {
  return mapCurrentUser(await apiGetMe());
}

/** 更新当前登录用户的公开资料与基础信息。 */
export async function v2PatchMe(
  form: UpdateUserProfileFormVM
): Promise<CurrentUserVM> {
  return mapCurrentUser(await apiPatchMe(mapUpdateProfileForm(form)));
}

/** 提交邮箱验证码完成当前账号绑定邮箱变更。 */
export async function v2ChangeEmail(
  form: ChangeEmailFormVM
): Promise<ChangeEmailVM> {
  return mapChangeEmail(await apiChangeEmail(mapChangeEmailForm(form)));
}

/** 上传新头像表单数据并返回规范化后的头像视图模型。 */
export async function v2UpdateAvatar(
  formData: FormData
): Promise<AvatarVM> {
  return mapAvatar(await apiUpdateAvatar(formData));
}

/** 按关键词、认证筛选与排序分页搜索用户，支持传入 `AbortSignal` 取消防抖前的旧请求。 */
export async function v2SearchUsers(
  query: UserSearchRequestVM,
  signal?: AbortSignal
): Promise<UserSearchPageVM> {
  const result = await apiSearchUsers({
    q: query.q,
    verified: query.verified,
    sort: query.sort,
    page: query.page,
    page_size: query.pageSize
  }, signal);
  return mapPageMeta(result, result.items.map(mapPublicUser));
}

/** 按用户 ID 获取他人公开资料卡片信息。 */
export async function v2GetUserById(
  userId: number
): Promise<PublicUserVM> {
  return mapPublicUser(await apiGetUserById(userId));
}

/** 获取推荐关注用户列表（按 `limit` 控制返回数量）。 */
export async function v2RecommendedUsers(limit: number): Promise<PublicUserVM[]> {
  return (await apiRecommendedUsers(limit)).map(mapPublicUser);
}

/** 获取指定用户的创作者综合分析统计。 */
export async function v2GetUserAnalytics(
  userId: number
): Promise<UserAnalyticsVM> {
  return mapAnalytics(await apiGetUserAnalytics(userId));
}

/** 获取指定用户近 N 天按日拆分的创作者趋势序列，支持取消过期图表请求。 */
export async function v2GetUserDailyAnalytics(
  userId: number,
  query: {
    days?: number;
  } = {},
  signal?: AbortSignal
): Promise<UserDailyAnalyticsVM[]> {
  return (
    await apiGetUserDailyAnalytics(userId, query, signal)
  ).map(mapDailyAnalytics);
}

/** 分页查询指定用户的粉丝列表。 */
export async function v2ListUserFollowers(
  userId: number,
  request: UserRelationshipListRequestVM = {}
): Promise<UserRelationshipPageVM> {
  const result = await apiListUserFollowers(userId, {
    page: request.page,
    page_size: request.pageSize
  });
  return mapPageMeta(
    result,
    result.items.map(mapPublicUser)
  );
}

/** 分页查询指定用户正在关注的用户列表。 */
export async function v2ListUserFollowing(
  userId: number,
  request: UserRelationshipListRequestVM = {}
): Promise<UserRelationshipPageVM> {
  const result = await apiListUserFollowing(userId, {
    page: request.page,
    page_size: request.pageSize
  });
  return mapPageMeta(
    result,
    result.items.map(mapPublicUser)
  );
}

/** 关注目标用户并返回更新后的关系与粉丝总数。 */
export async function v2FollowUser(
  userId: number
): Promise<FollowUserVM> {
  return mapFollowResult(await apiFollowUser(userId));
}

/** 取消关注目标用户并返回更新后的关系与粉丝总数。 */
export async function v2UnfollowUser(
  userId: number
): Promise<FollowUserVM> {
  return mapFollowResult(await apiUnfollowUser(userId));
}
