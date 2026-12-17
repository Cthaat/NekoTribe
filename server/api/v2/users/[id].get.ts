// GET /api/v2/users/:id 路由入口：按目标用户 ID 查询公开主页资料（附带当前登录用户的关注/屏蔽视角状态）。
// 外层由 `defineV2Handler` 先设置 `private, no-store` 禁缓存，再进入 `safeAuthEntry` 严格校验规范正整数 `id` 并委托 `v2GetUserById`。
import { getRouterParam, setResponseHeader } from 'h3';
import { v2GetUserById } from '~/server/services/v2/users';
import { defineV2Handler, v2BadRequest } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

// 业务处理闭包：校验路径 `id` 必须为无前导零且在安全整数范围内的正整数后查询目标用户资料
const handler = safeAuthEntry((event, connection) => {
  const raw = getRouterParam(event, 'id') ?? '';
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) {
    v2BadRequest('id 参数错误');
  }
  return v2GetUserById(event, connection, id);
});

export default defineV2Handler((event, connection) => {
  // 响应内包含面向当前登录者的关系状态，禁止任何共享缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return handler(event, connection);
});
