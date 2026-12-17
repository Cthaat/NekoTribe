// GET /api/v2/tags/:name/posts 路由入口：分页查询指定话题标签下的帖子列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，解码并校验非空路径参数 `name` 后，
// 以 `{ mode: 'tag', tag_name: name }` 委托 `v2ListPosts` 拉取可见帖子。
import { v2ListPosts } from '~/server/services/v2/posts';
import { getRouterParam } from 'h3';
import {
  defineV2Handler,
  v2BadRequest
} from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => {
  // 对路径中的标签名进行 URL 解码，防止空标签名进入下游查询
  const name = getRouterParam(event, 'name', { decode: true });
  if (!name) v2BadRequest('name 参数错误');
  return v2ListPosts(event, connection, {
    mode: 'tag',
    tag_name: name
  });
}));
