/**
 * 群组（Groups）领域前端服务层。
 *
 * 职责与核心流程：
 * - 统一封装群组发现/已加入列表、CRUD、成员审批/禁言/角色变更/群主转让、群通知偏好与邀请收发；
 * - 提供群组帖子与评论的 DTO→ViewModel 映射、发帖/加入操作权限推导、置顶/公告排序以及多群聚合信息流分页拉取；
 * - 在跨多群并发拉取与翻页场景下，通过 Nuxt 上下文恢复、并发批控（每批 8 群）与 `current()` 竞态校验保障一致性和性能。
 */
import {
  v2ApproveGroupMember,
  v2ChangeGroupMemberRole,
  v2CreateGroup,
  v2CreateGroupPostComment,
  v2CreateGroupInvite,
  v2CreateGroupPost,
  v2DeleteGroup,
  v2DeleteGroupPostComment,
  v2DeleteGroupPost,
  v2GetGroupNotificationPreference,
  v2GetGroupById,
  v2GetGroupBySlug,
  v2GetGroupPost,
  v2JoinGroup,
  v2LeaveGroup,
  v2ListGroupPostComments,
  v2ListGroupInvites,
  v2ListGroupMembers,
  v2ListGroupPosts,
  v2ListHomeGroupActivity,
  v2ListGroups,
  v2ListMyGroupInvites,
  v2ListMyGroups,
  v2ListPopularGroups,
  v2MuteGroupMember,
  v2PatchGroup,
  v2PutGroupNotificationPreference,
  v2RemoveGroupMember,
  v2RespondGroupInvite,
  v2SetGroupCommentLikeStatus,
  v2SetGroupPostLikeStatus,
  v2SetGroupPostPinStatus,
  v2TransferGroupOwnership,
  v2UnmuteGroupMember
} from '@/api/v2/groups';
import type {
  V2CreateGroupInviteData,
  V2CreateGroupCommentPayload,
  V2CreateGroupPostPayload,
  V2CreateGroupPayload,
  V2GroupCategory,
  V2Group,
  V2GroupComment,
  V2GroupCommentLikeData,
  V2GroupNotificationPreference,
  V2GroupPostLikeData,
  V2GroupMember,
  V2GroupPost,
  V2GroupPostListType,
  V2GroupPrivacy,
  V2GroupRole,
  V2PublicUser
} from '@/types/v2';
import type {
  CreateGroupData,
  Group,
  GroupDetailResult,
  GroupFiltersData,
  GroupInviteView,
  GroupListResult,
  GroupMember,
  GroupOwner,
  GroupPost,
  GroupPostFeedOptions,
  GroupPostFeedResult,
  GroupPostGroup,
  GroupStatsData,
  UpdateGroupData
} from '@/types/groups';
import type {
  CommentLikeVM,
  CommentVM,
  PageViewModel,
  PostAuthorVM
} from '@/types/posts';
import {
  normalizePublicMediaUrl,
  normalizeAvatarUrl,
  normalizeNullableAssetUrl
} from '@/utils/assets';

/** 允许的群组隐私级别枚举白名单，用于过滤页面传入的筛选字符串。 */
const groupPrivacyValues = [
  'public',
  'private',
  'secret'
] as const;

/** 允许的群组分类枚举白名单，用于过滤页面传入的分类参数。 */
const groupCategoryValues = [
  'tech',
  'game',
  'music',
  'art',
  'life',
  'study',
  'work',
  'other'
] as const;

/** 具备管理权限的高阶群角色集合，用于派生前端 `isAdmin` 标识。 */
const elevatedRoles: V2GroupRole[] = [
  'owner',
  'admin',
  'moderator'
];

/** 校验字符串是否为合法的 `V2GroupPrivacy` 枚举值。 */
function isGroupPrivacy(
  value: string
): value is V2GroupPrivacy {
  return groupPrivacyValues.some(item => item === value);
}

/** 将界面筛选值（如 `'all'`）规范化为后端可选的隐私参数。 */
function toOptionalGroupPrivacy(
  value: string
): V2GroupPrivacy | undefined {
  return isGroupPrivacy(value) ? value : undefined;
}

/** 校验字符串是否为合法的 `V2GroupCategory` 枚举值。 */
function isGroupCategory(
  value: string
): value is V2GroupCategory {
  return groupCategoryValues.some(item => item === value);
}

/** 将界面分类筛选值规范化为后端可选分类参数。 */
function toOptionalGroupCategory(
  value: string
): V2GroupCategory | undefined {
  return isGroupCategory(value) ? value : undefined;
}

/** 提取公开用户的展示名称，昵称缺省时回退为用户名。 */
function publicUserName(user: V2PublicUser): string {
  return user.display_name || user.username;
}

/** 将公开用户 DTO 映射为群主/邀请人精简视图模型。 */
function mapOwner(user: V2PublicUser): GroupOwner {
  return {
    id: user.user_id,
    username: user.username,
    nickname: publicUserName(user),
    avatar: normalizeAvatarUrl(user.avatar_url)
  };
}

/** 将 v2 群组 DTO 转换为前端 `Group` 视图模型，并从 `membership` 派生群主/管理员布尔标记。 */
export function mapV2GroupToGroup(group: V2Group): Group {
  const role = group.membership.role;
  return {
    id: group.group_id,
    slug: group.slug,
    name: group.name,
    description: group.description,
    avatar: normalizeNullableAssetUrl(group.avatar_url) || '',
    coverImage:
      normalizeNullableAssetUrl(group.cover_url) || undefined,
    privacy: group.privacy,
    isActive: group.is_active === 1,
    joinApproval: group.join_approval,
    postPermission: group.post_permission,
    memberCount: group.member_count,
    postCount: group.post_count,
    createdAt: group.created_at,
    updatedAt: group.updated_at,
    owner: mapOwner(group.owner),
    isMember: group.membership.is_member,
    isOwner: role === 'owner',
    isAdmin: role ? elevatedRoles.includes(role) : false,
    membershipRole: role,
    membershipStatus: group.membership.status,
    category: group.category,
    tags: group.tags
  };
}

/** 将 v2 群成员 DTO 转换为 `GroupMember`（优先展示群内自定义昵称，映射禁言状态与截止时间）。 */
export function mapV2MemberToGroupMember(
  member: V2GroupMember
): GroupMember {
  const displayName =
    member.nickname || publicUserName(member.user);
  return {
    id: member.member_id,
    userId: member.user.user_id,
    username: member.user.username,
    nickname: displayName,
    avatar: normalizeAvatarUrl(member.user.avatar_url),
    role: member.role,
    status: member.status,
    joinedAt: member.joined_at,
    isMuted: member.status === 'muted',
    mutedUntil: member.mute_until ?? undefined
  };
}

/** 将公开用户 DTO 适配为通用帖子/评论作者视图模型。 */
function mapV2PublicUserToPostAuthor(
  user: V2PublicUser
): PostAuthorVM {
  return {
    id: user.user_id,
    username: user.username,
    name: publicUserName(user),
    avatarUrl: normalizeAvatarUrl(user.avatar_url),
    bio: user.bio,
    location: user.location,
    website: user.website,
    verified: user.is_verified === 1,
    followersCount: user.followers_count,
    followingCount: user.following_count,
    postsCount: user.posts_count,
    likesCount: user.likes_count,
    relation: user.relationship.relation
  };
}

/** 将群组帖子评论 DTO 转换为通用 `CommentVM` 结构。 */
function mapV2GroupCommentToComment(
  comment: V2GroupComment
): CommentVM {
  return {
    id: comment.comment_id,
    postId: comment.post_id,
    author: mapV2PublicUserToPostAuthor(comment.author),
    parentCommentId: comment.parent_comment_id,
    rootCommentId: null,
    content: comment.content,
    counts: {
      likes: comment.likes_count,
      replies: 0
    },
    viewer: {
      hasLiked: comment.is_liked_by_me,
      canDelete: comment.can_delete_by_me
    },
    createdAt: comment.created_at,
    updatedAt: comment.updated_at
  };
}

/** 根据公开媒体 URL 扩展名推断图片或视频类型。 */
function mediaTypeFromUrl(url: string): 'image' | 'video' {
  return /\.(mp4|webm|mov|m4v)$/i.test(url)
    ? 'video'
    : 'image';
}

/** 将 v2 群组帖子 DTO 转换为 `GroupPost` 视图模型（保留投票与 Markdown 可选字段并规范化媒体链接）。 */
function mapV2PostToGroupPost(
  post: V2GroupPost
): GroupPost {
  return {
    id: post.post_id,
    groupId: post.group_id,
    ...(post.poll ? {poll:post.poll} : {}),
    ...(post.markdown === undefined ? {} : {markdown:post.markdown}),
    content: post.content,
    author: {
      ...mapOwner(post.author),
      relation: post.author.relationship?.relation,
      role: 'member'
    },
    media: post.media_urls.map(rawUrl => {
      const url = normalizePublicMediaUrl(rawUrl);
      return {
        type: mediaTypeFromUrl(url),
        url
      };
    }),
    isPinned: post.is_pinned,
    isAnnouncement: post.is_announcement,
    likeCount: post.likes_count,
    commentCount: post.comments_count,
    isLiked: post.is_liked_by_me,
    createdAt: post.created_at
  };
}

/** 提取群组核心元信息与当前用户的评论/管理权限，挂载到帖子对象供卡片渲染。 */
function mapGroupToPostGroup(group: Group): GroupPostGroup {
  return {
    id: group.id,
    name: group.name,
    avatar: group.avatar,
    privacy: group.privacy,
    isActive: group.isActive,
    isMember: group.isMember,
    canComment: group.membershipStatus === 'active',
    canManage: !!(group.isOwner || group.isAdmin)
  };
}

/** 前端兜底校验群组帖子是否符合请求的列表类型过滤条件（置顶/公告/全部）。 */
function matchesGroupPostType(
  post: GroupPost,
  type: V2GroupPostListType
): boolean {
  if (type === 'pinned') return !!post.isPinned;
  if (type === 'announcement') return !!post.isAnnouncement;
  return true;
}

/** 对聚合后的群组帖子按优先级排序：置顶(2) > 公告(1) > 普通(0)，同级按发布时间倒序、ID 倒序。 */
function sortGroupPosts(posts: GroupPost[]): GroupPost[] {
  const rank = (post: GroupPost) => post.isPinned ? 2 : post.isAnnouncement ? 1 : 0;
  return [...posts].sort((a, b) => {
    return rank(b) - rank(a) ||
      (Date.parse(b.createdAt) - Date.parse(a.createdAt)) ||
      b.id - a.id;
  });
}

/**
 * 在前端对群组列表执行关键词、隐私、分类兜底过滤及客户端排序（最新/最活跃/人数最多）。
 * 分类过滤仅在结果集中存在非空 `category` 字段时生效，兼容未返回分类字段的旧数据。
 */
function applyLocalGroupFilters(
  groups: Group[],
  filters: GroupFiltersData
): Group[] {
  let result = [...groups];
  const query = filters.search.trim().toLowerCase();

  if (query) {
    result = result.filter(
      group =>
        group.name.toLowerCase().includes(query) ||
        group.description.toLowerCase().includes(query)
    );
  }

  if (filters.privacy !== 'all') {
    result = result.filter(
      group => group.privacy === filters.privacy
    );
  }

  if (
    filters.category !== 'all' &&
    result.some(group => group.category)
  ) {
    const category = toOptionalGroupCategory(filters.category);
    result = result.filter(
      group => group.category === category
    );
  }

  switch (filters.sortBy) {
    case 'newest':
      return result.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() -
          new Date(a.createdAt).getTime()
      );
    case 'active':
      return result.sort(
        (a, b) => b.postCount - a.postCount
      );
    case 'members':
    case 'popular':
    default:
      return result.sort(
        (a, b) => b.memberCount - a.memberCount
      );
  }
}

/** 构造全零默认群组统计数据结构。 */
function emptyGroupStats(): GroupStatsData {
  return {
    totalGroups: 0,
    myGroups: 0,
    pendingInvites: 0,
    todayPosts: 0,
    activeMembers: 0,
    newMembers: 0
  };
}

/** 基于当前已加载群组列表与总数汇总前端群组概览指标。 */
export function buildGroupStats(
  groups: Group[],
  totalGroups: number,
  myGroups: number
): GroupStatsData {
  return {
    ...emptyGroupStats(),
    totalGroups,
    myGroups,
    activeMembers: groups.reduce(
      (sum, group) => sum + group.memberCount,
      0
    ),
    todayPosts: groups.reduce(
      (sum, group) => sum + group.postCount,
      0
    )
  };
}

/** 分页查询发现页公开/可见群组列表，并在返回后应用本地筛选与排序。 */
export async function listDiscoverGroups(
  filters: GroupFiltersData,
  page: number,
  pageSize: number
): Promise<GroupListResult> {
  const result = await v2ListGroups({
    q: filters.search.trim() || undefined,
    privacy: toOptionalGroupPrivacy(filters.privacy),
    category: toOptionalGroupCategory(filters.category),
    page,
    page_size: pageSize
  });
  const groups = applyLocalGroupFilters(
    result.items.map(mapV2GroupToGroup),
    filters
  );
  return {
    groups,
    total: result.meta?.total ?? groups.length,
    hasNext: !!result.meta?.has_next
  };
}

/** 获取热门群组推荐列表（固定上限 10 个，无后续分页）。 */
export async function listPopularGroups(): Promise<GroupListResult> {
  const { items } = await v2ListPopularGroups({ limit: 10 });
  const groups = items.map(mapV2GroupToGroup);
  return { groups, total: groups.length, hasNext: false };
}

/** 分页查询当前用户已加入的群组列表，并在客户端补充本地排序与筛选。 */
export async function listJoinedGroups(
  filters: GroupFiltersData,
  page: number,
  pageSize: number
): Promise<GroupListResult> {
  const result = await v2ListMyGroups({
    q: filters.search.trim() || undefined,
    privacy: toOptionalGroupPrivacy(filters.privacy),
    category: toOptionalGroupCategory(filters.category),
    page,
    page_size: pageSize
  });
  const groups = applyLocalGroupFilters(
    result.items.map(mapV2GroupToGroup),
    filters
  );
  return {
    groups,
    total: result.meta?.total ?? groups.length,
    hasNext: !!result.meta?.has_next
  };
}

/** 通过最小页大小（page_size=1）探测请求获取当前用户已加入群组总数。 */
export async function countJoinedGroups(): Promise<number> {
  const result = await v2ListMyGroups({
    page: 1,
    page_size: 1
  });
  return result.meta?.total ?? result.items.length;
}

/** 创建新群组：非公开群默认开启入群审批（`join_approval`），默认全员可发帖。 */
export async function createGroup(
  data: CreateGroupData
): Promise<Group> {
  const payload: V2CreateGroupPayload = {
    name: data.name,
    description: data.description,
    avatar_url: data.avatar || null,
    cover_url: data.coverImage || null,
    category: data.category,
    tags: data.tags,
    privacy: data.privacy,
    join_approval: data.privacy !== 'public',
    post_permission: 'all'
  };
  return mapV2GroupToGroup(await v2CreateGroup(payload));
}

/** 按数字 ID 获取单个群组详情。 */
export async function getGroup(groupId: number): Promise<Group> {
  return mapV2GroupToGroup(await v2GetGroupById(groupId));
}

/** 按 URL slug 获取单个群组详情。 */
export async function getGroupBySlug(slug: string): Promise<Group> {
  return mapV2GroupToGroup(await v2GetGroupBySlug(slug));
}

/** 更新群组基本资料、隐私及发帖权限配置并返回最新视图模型。 */
export async function updateGroup(
  groupId: number,
  data: UpdateGroupData
): Promise<Group> {
  return mapV2GroupToGroup(
    await v2PatchGroup(groupId, {
      name: data.name,
      description: data.description,
      avatar_url: data.avatar || null,
      cover_url: data.coverImage || null,
      category: data.category,
      tags: data.tags,
      privacy: data.privacy,
      join_approval: data.joinApproval,
      post_permission: data.postPermission
    })
  );
}

/** 解散并删除指定群组。 */
export async function deleteGroup(
  groupId: number
): Promise<void> {
  await v2DeleteGroup(groupId);
}

/** 查询当前用户对指定群组的通知提醒偏好。 */
export async function getGroupNotificationPreference(
  groupId: number
): Promise<V2GroupNotificationPreference> {
  return await v2GetGroupNotificationPreference(groupId);
}

/** 更新当前用户对指定群组的通知提醒开关。 */
export async function setGroupNotificationPreference(
  groupId: number,
  isEnabled: boolean
): Promise<V2GroupNotificationPreference> {
  return await v2PutGroupNotificationPreference(
    groupId,
    isEnabled
  );
}

/** 申请加入或直接加入指定群组，返回后端返回的成员状态（如 `active` / `pending`）。 */
export async function joinGroup(
  groupId: number
): Promise<string> {
  const result = await v2JoinGroup(groupId);
  return result.status;
}

/** 退出指定群组（或撤销待审核入群申请）。 */
export async function leaveGroup(
  groupId: number
): Promise<void> {
  await v2LeaveGroup(groupId);
}

/**
 * 根据群组隐私策略与当前成员状态推导主操作按钮（加入/申请加入/取消申请/退出）；
 * 群主、被封禁或秘密群非成员不可执行常规进退群操作，返回 `null`。
 */
export function groupMembershipAction(group: Group) {
  const status = group.membershipStatus;
  if (group.isOwner || group.membershipRole === 'owner') return null;
  if (status === 'pending') return { event: 'leave', label: 'cancelRequest' } as const;
  if (status === 'active' || status === 'muted') return { event: 'leave', label: 'leave' } as const;
  // 已存在其他状态（如 banned）或非公开秘密群不可自行发起加入
  if (status || group.isMember || group.privacy === 'secret') return null;
  return {
    event: 'join',
    label: group.privacy === 'public' && !group.joinApproval ? 'join' : 'requestJoin'
  } as const;
}

/**
 * 并发加载群组详情首屏的成员列表与帖子列表。
 * 先按隐私与当前成员状态裁剪无权限的请求，再用 `Promise.allSettled` 实现部分失败降级。
 */
export async function loadGroupDetail(
  group: Group
): Promise<GroupDetailResult> {
  const status = group.membershipStatus;
  // 被封禁者不可看成员；公开群或有效/禁言成员可读取成员列表，公开群或活跃成员可读取帖子
  const canReadMembers = status !== 'banned' &&
    (group.privacy === 'public' || status === 'active' || status === 'muted');
  const canReadPosts = group.privacy === 'public' || status === 'active';
  const [membersResult, postsResult] = await Promise.allSettled([
    canReadMembers ? v2ListGroupMembers(group.id, {
      page: 1,
      page_size: 20
    }) : null,
    canReadPosts ? v2ListGroupPosts(group.id, {
      page: 1,
      page_size: 10
    }) : null
  ]);

  return {
    members:
      membersResult.status === 'fulfilled' && membersResult.value
        ? membersResult.value.items.map(
            mapV2MemberToGroupMember
          )
        : [],
    posts:
      postsResult.status === 'fulfilled' && postsResult.value
        ? postsResult.value.items.map(mapV2PostToGroupPost)
        : []
  };
}

/** 分页查询指定群组的帖子列表，并做类型兜底过滤。 */
export async function listGroupPosts(
  groupId: number,
  page: number,
  pageSize: number,
  type: V2GroupPostListType = 'all'
): Promise<{
  posts: GroupPost[];
  total: number;
  hasNext: boolean;
}> {
  const result = await v2ListGroupPosts(groupId, {
    type,
    page,
    page_size: pageSize
  });
  const posts = result.items
    .map(mapV2PostToGroupPost)
    .filter(post => matchesGroupPostType(post, type));
  return {
    posts,
    total: result.meta?.total ?? posts.length,
    hasNext: !!result.meta?.has_next
  };
}

/** 首页群组动态流条目的扩展视图类型（附带所属群 ID 与名称）。 */
export type HomeGroupPost = GroupPost & { groupId: number; groupName: string };

/** 分页获取首页聚合的群组动态帖子流。 */
export async function listHomeGroupActivity(page: number, pageSize: number): Promise<PageViewModel<HomeGroupPost>> {
  const result = await v2ListHomeGroupActivity(page, pageSize);
  return {
    items: result.items.map(post => ({
      ...mapV2PostToGroupPost(post), groupId: post.group_id, groupName: post.group_name,
    })),
    page, pageSize, total: result.meta?.total ?? result.items.length, hasNext: result.meta?.has_next === true,
  };
}

/**
 * 跨所有已加入群组聚合并切片指定页的帖子流。
 *
 * 策略说明：
 * - 为确保跨群全局排序后第 `page` 页无遗漏，每个群最多拉取前 `end = page * pageSize` 条帖子；
 * - 按每批 8 个群分批并发请求控制瞬时连接数，每次异步边界通过 `current()` 检查调用是否已被新请求取代；
 * - 循环内置空页与 10000 页上限熔断，防止后端分页异常导致死循环。
 */
async function listJoinedGroupPostsForAllGroups(
  groups: Group[],
  type: V2GroupPostListType,
  page: number,
  pageSize: number,
  current: () => boolean
): Promise<GroupPostFeedResult> {
  const app = useNuxtApp();
  const end = page * pageSize;
  // Keep a fixed server page size when moving past the server's size cap.
  // 超过服务端单页上限（100）后保持固定批大小逐页翻取，保证跨页偏移不重叠漏项
  const batchSize = Math.min(100, end);
  async function readGroup(group: Group) {
    const groupContext = mapGroupToPostGroup(group);
    const posts = new Map<number, GroupPost>();
    let total = 0;
    for (let groupPage = 1; ; groupPage++) {
      if (!current()) throw Error('Group feed request superseded');
      const result = await app.runWithContext(() =>
        listGroupPosts(group.id, groupPage, batchSize, type));
      if (!current()) throw Error('Group feed request superseded');
      total = result.total;
      for (const post of result.posts) {
        posts.set(post.id, { ...post, group: groupContext });
      }
      if (!result.hasNext || posts.size >= end) break;
      // 后端声称 hasNext 却返回空列表或超过最大翻页保护上限时主动终止
      if (!result.posts.length || groupPage === 10000) {
        throw Error('Invalid group post pagination');
      }
    }
    return { total, posts: [...posts.values()] };
  }
  // 以 8 个群为一组并发拉取，兼顾吞吐量与浏览器并发连接限制
  const results: Awaited<ReturnType<typeof readGroup>>[] = [];
  for (let index = 0; index < groups.length; index += 8) {
    results.push(...await Promise.all(groups.slice(index, index + 8).map(readGroup)));
  }
  const allPosts = sortGroupPosts(
    results.flatMap(result => result.posts)
  );
  const start = (page - 1) * pageSize;
  const total = results.reduce((sum, result) => sum + result.total, 0);
  return {
    groups,
    posts: allPosts.slice(start, end),
    total,
    hasNext: total > end && allPosts.length > start
  };
}

/**
 * 加载用户已加入群组的帖子聚合流：先拉全已加入群组清单并按活跃度排序，
 * 指定 `options.groupId` 时单群直查，否则走跨群聚合分页。
 */
export async function listJoinedGroupPostFeed(
  options: GroupPostFeedOptions,
  current: () => boolean
): Promise<GroupPostFeedResult> {
  const app = useNuxtApp();
  const joined = new Map<number, Group>();
  // 逐页拉完用户全部已加入群组并按 group_id 去重，防死循环上限为 10000 页
  for (let page = 1; ; page++) {
    if (!current()) throw Error('Group feed request superseded');
    const groupsResult = await app.runWithContext(() =>
      v2ListMyGroups({ page, page_size: 100 }));
    if (!current()) throw Error('Group feed request superseded');
    for (const item of groupsResult.items) {
      joined.set(item.group_id, mapV2GroupToGroup(item));
    }
    if (!groupsResult.meta?.has_next) break;
    if (!groupsResult.items.length || page === 10000) throw Error('Invalid group pagination');
  }
  const groups = applyLocalGroupFilters(
    [...joined.values()],
    {
      search: '',
      privacy: 'all',
      category: 'all',
      sortBy: 'active'
    }
  );
  const type = options.type ?? 'all';

  // 若指定了单一目标群组，先确认用户仍在群内再走单群服务端直分页
  if (options.groupId) {
    const group = groups.find(
      item => item.id === options.groupId
    );
    if (!group) {
      return {
        groups,
        posts: [],
        total: 0,
        hasNext: false
      };
    }
    const result = await app.runWithContext(() => listGroupPosts(
      group.id,
      options.page,
      options.pageSize,
      type
    ));
    const groupContext = mapGroupToPostGroup(group);
    return {
      groups,
      posts: result.posts.map(post => ({
        ...post,
        group: groupContext
      })),
      total: result.total,
      hasNext: result.hasNext
    };
  }

  return await app.runWithContext(() => listJoinedGroupPostsForAllGroups(
    groups,
    type,
    options.page,
    options.pageSize,
    current
  ));
}

/** 并发拉取群组元信息与单篇群帖详情，校验所属群 ID 与帖子 ID 一致后组装返回。 */
export async function getGroupPost(groupId: number, postId: number): Promise<GroupPost> {
  const [group, post] = await Promise.all([getGroup(groupId), v2GetGroupPost(groupId, postId)]);
  // 防御性核验返回体归属，防止跨群错误拼装上下文
  if (group.id !== groupId || post.post_id !== postId || post.group_id !== groupId) {
    throw new Error('Invalid group post');
  }
  return { ...mapV2PostToGroupPost(post), group: mapGroupToPostGroup(group) };
}

/** 在指定群组中发布新帖子并映射为 `GroupPost` 视图模型。 */
export async function createGroupPost(
  groupId: number,
  payload: V2CreateGroupPostPayload,
  signal?: AbortSignal
): Promise<GroupPost> {
  return mapV2PostToGroupPost(
    await v2CreateGroupPost(groupId, payload, signal)
  );
}

/** 判断当前用户是否有权在该群组发帖：必须处于 `active` 成员态且满足群组发帖角色门槛。 */
export function canPublishGroupPost(group: Group): boolean {
  if (group.membershipStatus !== 'active') return false;
  const role = group.membershipRole;
  return group.postPermission === 'all' ||
    (group.postPermission === 'moderator_up' && (role === 'moderator' || role === 'admin' || role === 'owner')) ||
    (group.postPermission === 'admin_only' && (role === 'admin' || role === 'owner'));
}

/** 删除指定群组帖子。 */
export async function deleteGroupPost(
  groupId: number,
  postId: number
): Promise<void> {
  await v2DeleteGroupPost(groupId, postId);
}

/** 设置或取消指定群组帖子的置顶状态。 */
export async function setGroupPostPinStatus(
  groupId: number,
  postId: number,
  isPinned: boolean
) {
  return await v2SetGroupPostPinStatus(
    groupId,
    postId,
    isPinned
  );
}

/** 切换指定群组帖子的点赞状态。 */
export async function setGroupPostLikeStatus(
  groupId: number,
  postId: number,
  liked: boolean
): Promise<V2GroupPostLikeData> {
  return await v2SetGroupPostLikeStatus(
    groupId,
    postId,
    liked
  );
}

/** 分页查询群组帖子评论，支持按时间/热度排序以及定位单条高亮 `commentId`。 */
export async function listGroupPostComments(
  groupId: number,
  postId: number,
  page = 1,
  pageSize = 50,
  commentId?: number,
  sort: 'newest' | 'oldest' | 'popular' = 'newest'
): Promise<{
  comments: CommentVM[];
  total: number;
  hasNext: boolean;
}> {
  const result = await v2ListGroupPostComments(groupId, postId, {
    page,
    page_size: pageSize,
    sort,
    ...(commentId === undefined ? {} : {comment_id: commentId})
  });
  const comments = result.items.map(mapV2GroupCommentToComment);
  return {
    comments,
    total: result.meta?.total ?? comments.length,
    hasNext: !!result.meta?.has_next
  };
}

/** 发表群组帖子评论或楼中楼回复。 */
export async function createGroupPostComment(
  groupId: number,
  postId: number,
  payload: V2CreateGroupCommentPayload
): Promise<CommentVM> {
  return mapV2GroupCommentToComment(
    await v2CreateGroupPostComment(groupId, postId, payload)
  );
}

/** 删除指定群组帖子评论。 */
export async function deleteGroupPostComment(
  groupId: number,
  postId: number,
  commentId: number
): Promise<void> {
  await v2DeleteGroupPostComment(groupId, postId, commentId);
}

/** 切换群组帖子评论的点赞状态并返回最新计数。 */
export async function setGroupCommentLikeStatus(
  groupId: number,
  postId: number,
  commentId: number,
  liked: boolean
): Promise<CommentLikeVM> {
  const result: V2GroupCommentLikeData =
    await v2SetGroupCommentLikeStatus(
      groupId,
      postId,
      commentId,
      liked
    );
  return {
    commentId: result.comment_id,
    isLiked: result.is_liked,
    likesCount: result.likes_count
  };
}

/** 分页查询群成员列表（每页 100 条），支持传入 `AbortSignal` 取消过期请求。 */
export async function listGroupMembers(
  groupId: number,
  page: number,
  signal?: AbortSignal
): Promise<{ members: GroupMember[]; hasNext: boolean }> {
  const result = await v2ListGroupMembers(groupId, {
    page,
    page_size: 100
  }, signal);
  return {
    members: result.items.map(mapV2MemberToGroupMember),
    hasNext: result.meta?.has_next === true
  };
}

/** 审批待加入成员申请（通过或拒绝）。 */
export async function approveGroupMember(
  groupId: number,
  memberId: number,
  approved: boolean
): Promise<void> {
  await v2ApproveGroupMember(groupId, memberId, approved);
}

/** 将指定成员移出群组。 */
export async function removeGroupMember(
  groupId: number,
  userId: number
): Promise<void> {
  await v2RemoveGroupMember(groupId, userId);
}

/** 调整群成员的非群主角色（管理员/版主/普通成员）。 */
export async function changeGroupMemberRole(
  groupId: number,
  userId: number,
  role: Exclude<V2GroupRole, 'owner'>
): Promise<void> {
  await v2ChangeGroupMemberRole(groupId, userId, role);
}

/** 禁言指定群成员并记录时长（小时）与可选原因。 */
export async function muteGroupMember(
  groupId: number,
  userId: number,
  durationHours: number,
  reason: string | null = null
): Promise<void> {
  await v2MuteGroupMember(groupId, userId, {
    duration_hours: durationHours,
    reason
  });
}

/** 解除指定群成员的禁言状态。 */
export async function unmuteGroupMember(
  groupId: number,
  userId: number
): Promise<void> {
  await v2UnmuteGroupMember(groupId, userId);
}

/** 将群主所有权转让给指定群成员。 */
export async function transferGroupOwnership(
  groupId: number,
  newOwnerId: number
): Promise<void> {
  await v2TransferGroupOwnership(groupId, newOwnerId);
}

/** 分页获取指定群组已签发的邀请链接列表（每页 20 条）。 */
export async function listGroupInvites(
  groupId: number,
  page: number,
  signal?: AbortSignal
) {
  return v2ListGroupInvites(groupId, {
    page,
    page_size: 20
  }, signal);
}

/** 按指定最大使用次数与有效小时数生成群组邀请数据。 */
export async function createGroupInviteData(
  groupId: number,
  maxUses: number,
  expireHours: number
): Promise<V2CreateGroupInviteData> {
  return await v2CreateGroupInvite(groupId, {
    max_uses: maxUses,
    expire_hours: expireHours
  });
}

/** 使用默认配置（最多 100 次、7 天有效）快速创建群组邀请并返回邀请链接。 */
export async function createGroupInvite(
  groupId: number
): Promise<string | null> {
  const result = await createGroupInviteData(groupId, 100, 168);
  return result.invite_url;
}

/**
 * 分页查询当前用户收到的群组邀请列表；
 * 若指定 `inviteId` 则精确筛选单条记录并关闭继续翻页，同时过滤掉关联群组已缺失的孤儿邀请。
 */
export async function listMyGroupInvites(page: number, signal?: AbortSignal, inviteId?: number) {
  const result = await v2ListMyGroupInvites({
    page,
    page_size: 20,
    ...(inviteId === undefined ? {} : { invite_id: inviteId })
  }, signal);
  const items: GroupInviteView[] = result.items
    .filter(invite => invite.group && (inviteId === undefined || invite.invite_id === inviteId))
    .map(invite => ({
      id: invite.invite_id,
      group: {
        id: invite.group?.group_id ?? 0,
        name: invite.group?.name ?? '',
        avatar:
          normalizeNullableAssetUrl(
            invite.group?.avatar_url ?? null
          ) || '',
        memberCount: invite.group?.member_count ?? 0,
        description: invite.group?.description ?? ''
      },
      inviter: mapOwner(invite.inviter),
      message: invite.message ?? undefined,
      createdAt: invite.created_at,
      expiresAt: invite.expires_at ?? undefined
    }));
  // 定向定位单条邀请时视为完整结果集，不再展示分页加载更多
  if (inviteId !== undefined) return { items, hasNext: false, total: items.length };
  return { items, hasNext: result.meta?.has_next === true, total: result.meta?.total ?? items.length };
}

/** 响应收到的群组邀请（接受或拒绝）。 */
export async function respondGroupInvite(
  inviteId: number,
  accept: boolean,
  signal?: AbortSignal
) {
  return v2RespondGroupInvite(inviteId, { accept }, signal);
}
