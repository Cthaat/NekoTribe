// 用户屏蔽（拉黑）与静音列表 V2 API 客户端：封装个人屏蔽/静音名单分页查询及关系增删，
// 写操作纳入 currentSessionMutation 以绑定当前登录身份，防止账号切换期间误变更他人黑名单。
import { toV2PagedResult, v2Request, v2RequestData } from './client';
import { currentSessionMutation } from './auth-mutation';
import type { V2PublicUser } from '@/types/v2';

// 用户可见性控制类型：blocks 表示拉黑屏蔽，mutes 表示仅静音隐藏动态
export type VisibilityKind = 'blocks' | 'mutes';
export type VisibilityUser = V2PublicUser & { expires_at?: string | null };

// 分页查询当前用户已拉黑或已静音的用户列表
export async function listUserVisibility(kind: VisibilityKind, page: number, pageSize: number) {
  return toV2PagedResult(await v2Request<VisibilityUser[], undefined, { page: number; page_size: number }>(
    `/api/v2/users/me/${kind}`,
    { query: { page, page_size: pageSize } }
  ));
}

// 新增或解除对目标用户的屏蔽/静音；仅在新增静音（kind === 'mutes' 且 !remove）时可选附带定时过期时间 expires_at
export function setUserVisibility(kind: VisibilityKind, target: number, remove: boolean, expiresAt?: string) {
  return currentSessionMutation(() => v2RequestData<unknown, { expires_at: string } | undefined>(
    `/api/v2/users/me/${kind}/${target}`,
    { method: remove ? 'DELETE' : 'POST', body: kind === 'mutes' && !remove && expiresAt ? { expires_at: expiresAt } : undefined }
  ));
}
