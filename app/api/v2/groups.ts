// 群组与群内社区 V2 API 客户端：覆盖首页群组动态流、群组发现/CRUD、成员入群审批与治理（角色/禁言/群主转让）、
// 群内帖子及评论互动（含投票、置顶与点赞回执校验）、审核日志以及邀请码预览与邀请响应。
import {
  toV2PagedResult,
  v2Request,
  v2RequestData
} from './client';
import { confirmsCreatedPoll } from './post-polls';
import type {
  V2CreateGroupInviteData,
  V2CreateGroupInvitePayload,
  V2CreateGroupCommentPayload,
  V2CreateGroupPostPayload,
  V2CreateGroupPayload,
  V2Group,
  V2GroupAuditEntry,
  V2GroupComment,
  V2GroupCommentLikeData,
  V2GroupInvite,
  V2GroupInviteListQuery,
  V2MyGroupInviteListQuery,
  V2GroupListQuery,
  V2GroupMember,
  V2GroupMemberStatusData,
  V2GroupMemberListQuery,
  V2GroupPost,
  V2GroupPostLikeData,
  V2GroupPostListQuery,
  V2GroupPostPinStatusData,
  V2GroupNotificationPreference,
  V2JoinGroupData,
  V2JoinGroupPayload,
  V2PagedResult,
  V2PageQuery,
  V2PopularGroupsQuery,
  V2TransferGroupOwnershipData,
  V2UpdateGroupPayload,
  V2InviteResponseData,
  V2InviteCodeData,
  V2InviteResponsePayload
} from '@/types/v2';

// --- 群组动态流、审计日志与群组基础 CRUD ---

// 获取首页已加入群组的最新帖子聚合流
export async function v2ListHomeGroupActivity(page: number, pageSize: number) {
  return toV2PagedResult(await v2Request<(V2GroupPost & { group_name: string })[], undefined, V2PageQuery>(
    '/api/v2/feed/groups', { query: { page, page_size: pageSize } },
  ));
}

// 分页查询群组管理操作审计日志（每页固定 20 条）
export async function v2ListGroupAuditLogs(groupId: number, page: number, signal: AbortSignal) {
  return toV2PagedResult(await v2Request<V2GroupAuditEntry[], undefined, V2PageQuery>(
    `/api/v2/groups/${groupId}/audit-logs`,
    { method: 'GET', query: { page, page_size: 20 }, signal }
  ));
}

// 分页检索公开群组目录
export async function v2ListGroups(
  query: V2GroupListQuery = {}
): Promise<V2PagedResult<V2Group>> {
  const response = await v2Request<
    V2Group[],
    undefined,
    V2GroupListQuery
  >('/api/v2/groups', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 按活跃度分值分页获取热门群组榜单
export async function v2ListPopularGroups(
  query: V2PopularGroupsQuery = {}
): Promise<
  V2PagedResult<V2Group & { activity_score: number }>
> {
  const response = await v2Request<
    (V2Group & { activity_score: number })[],
    undefined,
    V2PopularGroupsQuery
  >('/api/v2/groups/popular', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 分页获取当前登录用户已加入的群组列表
export async function v2ListMyGroups(
  query: V2GroupListQuery = {},
  signal?: AbortSignal
): Promise<V2PagedResult<V2Group>> {
  const response = await v2Request<
    V2Group[],
    undefined,
    V2GroupListQuery
  >('/api/v2/users/me/groups', {
    method: 'GET',
    query,
    signal
  });
  return toV2PagedResult(response);
}

// 创建新群组并返回群组完整元数据
export async function v2CreateGroup(
  payload: V2CreateGroupPayload
): Promise<V2Group> {
  return await v2RequestData<V2Group, V2CreateGroupPayload>(
    '/api/v2/groups',
    {
      method: 'POST',
      body: payload
    }
  );
}

// 按数字主键获取群组详情，并校验返回的 group_id 与请求一致且为合法正整数
export async function v2GetGroupById(
  groupId: number
): Promise<V2Group> {
  const group = await v2RequestData<V2Group>(
    `/api/v2/groups/${groupId}`,
    {
      method: 'GET'
    }
  );
  if (!group || group.group_id !== groupId || !validGroupId(group.group_id)) {
    throw new Error('Invalid group detail response');
  }
  return group;
}

function validGroupId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0;
}

// 按路由 slug 获取群组详情，并校验返回的 slug 与主键合法性
export async function v2GetGroupBySlug(slug: string): Promise<V2Group> {
  const group = await v2RequestData<V2Group>(
    `/api/v2/groups/by-slug/${encodeURIComponent(slug)}`,
    { method: 'GET' }
  );
  if (!group || !validGroupId(group.group_id) || group.slug !== slug) {
    throw new Error('Invalid group detail response');
  }
  return group;
}

// 更新群组资料、入群规则或封面配置
export async function v2PatchGroup(
  groupId: number,
  payload: V2UpdateGroupPayload
): Promise<V2Group> {
  return await v2RequestData<
    V2Group,
    V2UpdateGroupPayload
  >(`/api/v2/groups/${groupId}`, {
    method: 'PATCH',
    body: payload
  });
}

// 解散/删除指定群组
export async function v2DeleteGroup(
  groupId: number
): Promise<void> {
  await v2RequestData<null>(`/api/v2/groups/${groupId}`, {
    method: 'DELETE'
  });
}

// 读取当前用户针对指定群组的通知开关偏好
export async function v2GetGroupNotificationPreference(
  groupId: number
): Promise<V2GroupNotificationPreference> {
  return await v2RequestData<V2GroupNotificationPreference>(
    `/api/v2/groups/${groupId}/notification-preference`,
    {
      method: 'GET'
    }
  );
}

// 设置当前用户针对指定群组的通知开关
export async function v2PutGroupNotificationPreference(
  groupId: number,
  isEnabled: boolean
): Promise<V2GroupNotificationPreference> {
  return await v2RequestData<
    V2GroupNotificationPreference,
    { is_enabled: boolean }
  >(`/api/v2/groups/${groupId}/notification-preference`, {
    method: 'PUT',
    body: { is_enabled: isEnabled }
  });
}

// --- 群组成员生命周期与治理 ---

// 通过邀请码预览目标群组基本信息与邀请有效性（未入群亦可访问）
export function v2GetInvitePreview(code: string): Promise<V2InviteCodeData> {
  return v2RequestData<V2InviteCodeData>(`/api/v2/groups/invite-codes/${encodeURIComponent(code)}`);
}

// 申请加入群组（可附带邀请码或入群验证理由）
export async function v2JoinGroup(
  groupId: number,
  payload: V2JoinGroupPayload = {}
): Promise<V2JoinGroupData> {
  return await v2RequestData<
    V2JoinGroupData,
    V2JoinGroupPayload
  >(`/api/v2/groups/${groupId}/members/current`, {
    method: 'POST',
    body: payload
  });
}

// 当前用户主动退出指定群组
export async function v2LeaveGroup(
  groupId: number
): Promise<void> {
  await v2RequestData<null>(
    `/api/v2/groups/${groupId}/members/current`,
    {
      method: 'DELETE'
    }
  );
}

// 分页查询群组成员列表（支持按审批状态/角色/关键词筛选）
export async function v2ListGroupMembers(
  groupId: number,
  query: V2GroupMemberListQuery = {},
  signal?: AbortSignal
): Promise<V2PagedResult<V2GroupMember>> {
  const response = await v2Request<
    V2GroupMember[],
    undefined,
    V2GroupMemberListQuery
  >(`/api/v2/groups/${groupId}/members`, {
    method: 'GET',
    query,
    signal
  });
  return toV2PagedResult(response);
}

// 审批通过或拒绝待审核的入群申请
export async function v2ApproveGroupMember(
  groupId: number,
  memberId: number,
  approved: boolean
): Promise<V2GroupMemberStatusData> {
  return await v2RequestData<
    V2GroupMemberStatusData,
    { approved: boolean }
  >(
    `/api/v2/groups/${groupId}/members/${memberId}/approval-status`,
    {
      method: 'PUT',
      body: { approved }
    }
  );
}

// 将指定成员移出群组
export async function v2RemoveGroupMember(
  groupId: number,
  userId: number
): Promise<void> {
  await v2RequestData<null>(
    `/api/v2/groups/${groupId}/members/${userId}`,
    {
      method: 'DELETE'
    }
  );
}

// 调整群成员角色（管理员/版主/普通成员）
export async function v2ChangeGroupMemberRole(
  groupId: number,
  userId: number,
  role: 'admin' | 'moderator' | 'member'
): Promise<V2GroupMemberStatusData> {
  return await v2RequestData<
    V2GroupMemberStatusData,
    { role: 'admin' | 'moderator' | 'member' }
  >(
    `/api/v2/groups/${groupId}/members/${userId}/role`,
    {
      method: 'PATCH',
      body: { role }
    }
  );
}

// 对指定群成员施加限时禁言
export async function v2MuteGroupMember(
  groupId: number,
  userId: number,
  payload: {
    duration_hours: number;
    reason?: string | null;
  }
): Promise<V2GroupMemberStatusData> {
  return await v2RequestData<
    V2GroupMemberStatusData,
    {
      duration_hours: number;
      reason?: string | null;
    }
  >(
    `/api/v2/groups/${groupId}/members/${userId}/mute-status`,
    {
      method: 'PUT',
      body: payload
    }
  );
}

// 提前解除群成员禁言状态
export async function v2UnmuteGroupMember(
  groupId: number,
  userId: number
): Promise<V2GroupMemberStatusData> {
  return await v2RequestData<V2GroupMemberStatusData>(
    `/api/v2/groups/${groupId}/members/${userId}/mute-status`,
    {
      method: 'DELETE'
    }
  );
}

// 将群主所有权转让给指定群内成员
export async function v2TransferGroupOwnership(
  groupId: number,
  newOwnerId: number
): Promise<V2TransferGroupOwnershipData> {
  return await v2RequestData<
    V2TransferGroupOwnershipData,
    { new_owner_id: number }
  >(`/api/v2/groups/${groupId}/ownership`, {
    method: 'PUT',
    body: { new_owner_id: newOwnerId }
  });
}

// --- 群组帖子与评论互动 ---

// 分页查询指定群组下的帖子列表
export async function v2ListGroupPosts(
  groupId: number,
  query: V2GroupPostListQuery = {}
): Promise<V2PagedResult<V2GroupPost>> {
  const response = await v2Request<
    V2GroupPost[],
    undefined,
    V2GroupPostListQuery
  >(`/api/v2/groups/${groupId}/posts`, {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 获取单篇群组帖子详情
export function v2GetGroupPost(groupId: number, postId: number): Promise<V2GroupPost> {
  return v2RequestData<V2GroupPost>(`/api/v2/groups/${groupId}/posts/${postId}`);
}

// 发布群组帖子（支持公告标记、投票与 Markdown 开关），并校验回执的群组归属、公告态、投票结构与格式开关一致性
export async function v2CreateGroupPost(
  groupId: number,
  payload: V2CreateGroupPostPayload,
  signal?: AbortSignal
): Promise<V2GroupPost> {
  const post = await v2RequestData<
    V2GroupPost,
    V2CreateGroupPostPayload
  >(`/api/v2/groups/${groupId}/posts`, {
    method: 'POST',
    body: payload,
    signal
  });
  if (post?.group_id !== groupId || !Number.isSafeInteger(post.post_id) || post.post_id < 1 ||
      post.is_announcement !== (payload.is_announcement ?? false) || payload.poll && !confirmsCreatedPoll(post.poll,payload.poll) ||
      payload.markdown !== undefined && post.markdown !== payload.markdown) {
    throw new Error('Invalid group post receipt');
  }
  return post;
}

// 删除群组帖子（管理员删帖时可附带审计原因）
export async function v2DeleteGroupPost(
  groupId: number,
  postId: number,
  reason: string | null = null
): Promise<void> {
  await v2RequestData<null, { reason: string | null }>(
    `/api/v2/groups/${groupId}/posts/${postId}`,
    {
      method: 'DELETE',
      body: { reason }
    }
  );
}

// 设置或取消群组帖子的置顶状态，并校验回执主键与布尔状态
export async function v2SetGroupPostPinStatus(
  groupId: number,
  postId: number,
  isPinned: boolean
): Promise<V2GroupPostPinStatusData> {
  const result = await v2RequestData<
    V2GroupPostPinStatusData,
    { is_pinned: boolean }
  >(`/api/v2/groups/${groupId}/posts/${postId}/pin-status`, {
    method: 'PUT',
    body: { is_pinned: isPinned }
  });
  if (result?.post_id !== postId || typeof result.is_pinned !== 'boolean') {
    throw new Error('Invalid group post pin receipt');
  }
  return result;
}

// 点赞或取消点赞群组帖子，并校验返回的点赞布尔态与非负计数
export async function v2SetGroupPostLikeStatus(
  groupId: number,
  postId: number,
  liked: boolean
): Promise<V2GroupPostLikeData> {
  const result = await v2RequestData<V2GroupPostLikeData>(
    `/api/v2/groups/${groupId}/posts/${postId}/likes`,
    {
      method: liked ? 'POST' : 'DELETE'
    }
  );
  if (result?.post_id !== postId || !validGroupReaction(result)) throw new Error('Invalid group post reaction receipt');
  return result;
}

function validGroupReaction(result: {is_liked: boolean; likes_count: number}) {
  return typeof result.is_liked === 'boolean' &&
    Number.isSafeInteger(result.likes_count) && result.likes_count >= 0;
}

// 分页查询群组帖子的评论列表（支持定位特定 comment_id 或按最新/最早/热门排序）
export async function v2ListGroupPostComments(
  groupId: number,
  postId: number,
  query: V2PageQuery & {comment_id?: number; sort?: 'newest' | 'oldest' | 'popular'} = {}
): Promise<V2PagedResult<V2GroupComment>> {
  const response = await v2Request<
    V2GroupComment[],
    undefined,
    typeof query
  >(`/api/v2/groups/${groupId}/posts/${postId}/comments`, {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 在群组帖子下发表评论或回复
export async function v2CreateGroupPostComment(
  groupId: number,
  postId: number,
  payload: V2CreateGroupCommentPayload
): Promise<V2GroupComment> {
  return await v2RequestData<
    V2GroupComment,
    V2CreateGroupCommentPayload
  >(`/api/v2/groups/${groupId}/posts/${postId}/comments`, {
    method: 'POST',
    body: payload
  });
}

// 删除指定的群组帖子评论
export async function v2DeleteGroupPostComment(
  groupId: number,
  postId: number,
  commentId: number
): Promise<void> {
  await v2RequestData<null>(
    `/api/v2/groups/${groupId}/posts/${postId}/comments/${commentId}`,
    {
      method: 'DELETE'
    }
  );
}

// 点赞或取消点赞群组评论，并校验回执中的评论 ID 与点赞计数合法性
export async function v2SetGroupCommentLikeStatus(
  groupId: number,
  postId: number,
  commentId: number,
  liked: boolean
): Promise<V2GroupCommentLikeData> {
  const result = await v2RequestData<V2GroupCommentLikeData>(
    `/api/v2/groups/${groupId}/posts/${postId}/comments/${commentId}/likes`,
    {
      method: liked ? 'POST' : 'DELETE'
    }
  );
  if (result?.comment_id !== commentId || !validGroupReaction(result)) throw new Error('Invalid group comment reaction receipt');
  return result;
}

// --- 群组邀请管理 ---

// 生成群组邀请链接或定向邀请指定用户
export async function v2CreateGroupInvite(
  groupId: number,
  payload: V2CreateGroupInvitePayload = {},
  signal?: AbortSignal
): Promise<V2CreateGroupInviteData> {
  return await v2RequestData<
    V2CreateGroupInviteData,
    V2CreateGroupInvitePayload
  >(`/api/v2/groups/${groupId}/invites`, {
    method: 'POST',
    body: payload,
    signal
  });
}

// 分页查询指定群组发出的邀请记录
export async function v2ListGroupInvites(
  groupId: number,
  query: V2GroupInviteListQuery = {},
  signal?: AbortSignal
): Promise<V2PagedResult<V2GroupInvite>> {
  const response = await v2Request<
    V2GroupInvite[],
    undefined,
    V2GroupInviteListQuery
  >(`/api/v2/groups/${groupId}/invites`, {
    method: 'GET',
    query,
    signal
  });
  return toV2PagedResult(response);
}

// 分页查询当前用户收到的群组邀请列表
export async function v2ListMyGroupInvites(
  query: V2MyGroupInviteListQuery = {},
  signal?: AbortSignal
): Promise<V2PagedResult<V2GroupInvite>> {
  const response = await v2Request<
    V2GroupInvite[],
    undefined,
    V2MyGroupInviteListQuery
  >('/api/v2/users/me/group-invites', {
    method: 'GET',
    query,
    signal
  });
  return toV2PagedResult(response);
}

// 接受或拒绝收到的某条群组邀请
export async function v2RespondGroupInvite(
  inviteId: number,
  payload: V2InviteResponsePayload,
  signal?: AbortSignal
): Promise<V2InviteResponseData> {
  return await v2RequestData<
    V2InviteResponseData,
    V2InviteResponsePayload
  >(`/api/v2/groups/invites/${inviteId}/responses`, {
    method: 'POST',
    body: payload,
    signal
  });
}
