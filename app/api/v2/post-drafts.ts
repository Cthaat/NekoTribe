// 帖子草稿与定时发布 V2 API 客户端：封装个人草稿分页查询、新建/覆写保存、删除、
// 定时排期/取消排期与立即发布，并通过 confirmsDraft 强制校验每次状态迁移后的服务端回执。
import type { V2PostDraft, V2PostDraftInput, V2PostDraftList } from '@/types/v2';
import { v2RequestData } from './client';

const base = '/api/v2/users/me/drafts';

// 断言服务端返回的草稿主键有效、与请求 ID（若有）匹配且状态符合预期迁移终态
function confirmsDraft(draft: V2PostDraft, id: number | null, status: V2PostDraft['status']): V2PostDraft {
  if (!draft || !Number.isSafeInteger(draft.draft_id) || draft.draft_id < 1 ||
      (id !== null && draft.draft_id !== id) || draft.status !== status) {
    throw new Error('Unconfirmed draft operation');
  }
  return draft;
}

// 按群组归属（null 表示主站动态草稿）与 before_id 游标拉取当前用户的草稿列表
export function v2ListPostDrafts(groupId: number | null, beforeId: number | null, signal?: AbortSignal) {
  return v2RequestData<V2PostDraftList, undefined, {group_id?:number;before_id?:number}>(base, {
    query:{group_id:groupId ?? undefined,before_id:beforeId ?? undefined}, signal,
  });
}

// 保存草稿：id 为 null 时 POST 新建，否则 PUT 覆盖；额外校验回执中的 group_id 防止草稿跨作用域保存
export async function v2SavePostDraft(payload: V2PostDraftInput, id: number | null, signal?: AbortSignal) {
  const draft = await v2RequestData<V2PostDraft, V2PostDraftInput>(id === null ? base : `${base}/${id}`, {
    method:id === null ? 'POST' : 'PUT', body:payload, signal,
  });
  if (draft?.payload?.group_id !== payload.group_id) throw new Error('Unconfirmed draft scope');
  return confirmsDraft(draft,id,'draft');
}

// 删除指定 ID 的草稿
export function v2DeletePostDraft(id: number, signal?: AbortSignal) {
  return v2RequestData<null>(`${base}/${id}`, {method:'DELETE',signal});
}

// 为草稿设置定时发布时间，并校验回执状态已转为 scheduled
export async function v2SchedulePostDraft(id: number, at: string, signal?: AbortSignal) {
  const draft = await v2RequestData<V2PostDraft, {scheduled_at:string}>(`${base}/${id}/schedule`, {
    method:'PUT',body:{scheduled_at:at},signal,
  });
  return confirmsDraft(draft,id,'scheduled');
}

// 取消草稿的定时发布排期，并校验状态回退为普通 draft
export async function v2UnschedulePostDraft(id: number, signal?: AbortSignal) {
  const draft = await v2RequestData<V2PostDraft>(`${base}/${id}/schedule`, {method:'DELETE',signal});
  return confirmsDraft(draft,id,'draft');
}

// 立即将草稿发布为正式帖子：除确认状态转为 published 外，强制断言返回有效的 published_post_id
export async function v2PublishPostDraft(id: number, signal?: AbortSignal) {
  const draft = confirmsDraft(await v2RequestData<V2PostDraft>(`${base}/${id}/publish`, {method:'POST',signal}),id,'published');
  if (!Number.isSafeInteger(draft.published_post_id) || draft.published_post_id === null || draft.published_post_id < 1) {
    throw new Error('Unconfirmed draft publication');
  }
  return draft;
}
