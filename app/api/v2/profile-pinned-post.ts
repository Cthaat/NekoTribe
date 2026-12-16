// 个人主页置顶帖子 V2 API 客户端：封装置顶帖读取、设置与取消置顶；
// 查询置顶帖时对后端 503 降级返回 null，确保主页主内容在置顶能力暂不可用时仍能正常渲染。
import type { V2Post } from '@/types/v2';
import { v2RequestData } from './client';

const ownPin = '/api/v2/users/me/pinned-post';

// 获取指定用户主页的置顶帖子：校验返回帖子作者与 profileId 一致，若接口返回 503 则静默降级为无置顶
export async function v2GetProfilePin(profileId: number, signal?: AbortSignal): Promise<V2Post | null> {
  try {
    const data = await v2RequestData<{post: V2Post | null}>(`/api/v2/users/${profileId}/pinned-post`, {signal});
    if (!data || (data.post !== null && data.post?.author?.user_id !== profileId)) throw new Error('Invalid profile pin');
    return data.post;
  } catch (error) {
    // 兼容 FetchError / 服务端包装错误多种状态码承载位置，仅吞掉 503 服务不可用错误
    const err = error as { statusCode?: number; status?: number; response?: { status?: number }; data?: { statusCode?: number } };
    if (
      err?.statusCode === 503 ||
      err?.status === 503 ||
      err?.response?.status === 503 ||
      err?.data?.statusCode === 503
    ) {
      return null;
    }
    throw error;
  }
}

// 将当前用户的指定帖子设为个人主页置顶，并核对回执中的 post_id
export async function v2SetProfilePin(postId: number, signal?: AbortSignal) {
  const data = await v2RequestData<{post_id:number},{post_id:number}>(ownPin,{method:'PUT',body:{post_id:postId},signal});
  if (data?.post_id !== postId) throw new Error('Unconfirmed profile pin');
}

// 取消当前用户个人主页的置顶帖子，并断言服务端返回空回执
export async function v2ClearProfilePin(signal?: AbortSignal) {
  if (await v2RequestData<null>(ownPin,{method:'DELETE',signal}) !== null) throw new Error('Unconfirmed profile unpin');
}
