// GET /api/v2/users/me 路由入口：读取当前登录用户的完整个人资料（含私有账号字段）。
// 外层 `defineV2Handler` 先写入 `Cache-Control: private, no-store` 防止敏感资料被缓存，再经 `safeAuthEntry` 委托 `v2GetMe`。
import { v2GetMe } from '~/server/services/v2/users';
import { setResponseHeader } from 'h3';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

// 预先包裹错误白名单守卫，避免内部驱动异常透出
const handler = safeAuthEntry(v2GetMe);
export default defineV2Handler((event, connection) => {
  // 个人私有资料严禁共享缓存与持久化缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return handler(event, connection);
});
