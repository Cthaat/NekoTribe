// 帖子互动前置可见性门禁：供点赞、收藏、转发、评论、投票等帖子互动服务调用。
// 借助数据库函数 fn_can_view_post 统一校验未删除状态、可见性范围与双向拉黑关系，无权时以 404 隐藏帖子存在性。
import type oracledb from 'oracledb';
import { v2NotFound, v2One } from '~/server/utils/v2';

// 断言 viewerId 可见目标未删除帖子，否则统一抛出 404 避免泄露私密或已屏蔽帖子的存在。
export async function v2RequireInteractionVisibility(
  connection: oracledb.Connection, viewerId: number, postId: number
): Promise<void> {
  const row = await v2One(connection, `
    SELECT p.post_id FROM n_posts p
    WHERE p.post_id = :post_id AND p.is_deleted = 0
      AND fn_can_view_post(:viewer_id, p.post_id) = 1
  `, {post_id: postId, viewer_id: viewerId});
  if (!row) v2NotFound('帖子不存在');
}
