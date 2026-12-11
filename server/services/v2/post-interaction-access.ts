import type oracledb from 'oracledb';
import { v2NotFound, v2One } from '~/server/utils/v2';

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
