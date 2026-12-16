// 帖子点赞用户列表查询服务：由 `/api/v2/posts/:id/likes` 路由调用。
// 基于规格契约 SQL 同时校验观察者对目标帖子的可见性与分页拉取点赞用户公开资料。
import { setResponseHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import statements from '../../../specifications/requirements/post-likers.json';
import { v2MapPublicUser } from '~/server/models/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { v2Auth, v2NotFound, v2Number, v2Ok, v2Page, v2PageMeta, v2Rows } from '~/server/utils/v2';

// 分页获取指定帖子的点赞用户列表；若契约查询返回空集（帖子不存在或不可见）则抛出 404，否则过滤占位行并封装分页响应。
export async function v2PostLikesUsers(event: H3Event, connection: Connection): Promise<V2Response<V2PublicUser[]>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  const postId = v2SafeRouterId(event, 'id');
  const page = v2Page(event);
  const rows = await v2Rows(connection, statements.list, {
    viewer_id: userId, post_id: postId, start_row: page.start, end_row: page.end
  });
  const first = rows[0];
  // 契约 SQL 在帖子可见但暂无点赞时仍返回 1 行总计占位行（TOTAL=0）；完全无行代表帖子不存在或无权查看。
  if (!first) v2NotFound('帖子不存在');
  // 过滤总计占位行（USER_ID <= 0）后映射为公开用户列表。
  return v2Ok(rows.filter(row => v2Number(row.USER_ID) > 0).map(v2MapPublicUser), 'success',
    v2PageMeta(page.page, page.page_size, v2Number(first.TOTAL)));
}
