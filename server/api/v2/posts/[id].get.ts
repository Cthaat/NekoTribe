// GET /api/v2/posts/:id
// 获取单条帖子详情（支持游客/登录态可见性过滤，并在成功读取后递增 `views_count`）。
// 外层统一先设置 `Cache-Control: private, no-store` 确保成功与错误响应均不被缓存，内层经 `safeAuthEntry` 校验规范正整数 `id` 后委托 `v2GetPost`。
import { getRouterParam, setResponseHeader } from 'h3';
import { v2GetPost } from '~/server/services/v2/posts';
import { defineV2Handler, v2BadRequest } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

// 经白名单错误清洗守卫包裹的参数校验与详情查询逻辑
const handler = safeAuthEntry((event, connection) => {
  // 仅接受无前导零且在 JS 安全整数范围内的规范正整数 ID，保持跨后端解析一致
  const raw = getRouterParam(event, 'id') ?? '';
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2GetPost(event, connection, id);
});

export default defineV2Handler((event, connection) => {
  // 帖子详情含当前查看者的点赞/收藏态及私密可见性判断，入口先行禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return handler(event, connection);
});
