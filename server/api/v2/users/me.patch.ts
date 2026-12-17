// PATCH /api/v2/users/me 路由入口：局部更新当前登录用户的个人资料字段（昵称、简介、主页信息等）。
// 先设置 `private, no-store` 禁缓存，再经 `safeAuthEntry` 委托 `v2PatchMe` 完成参数校验与资料落库。
import { v2PatchMe } from '~/server/services/v2/users';
import { setResponseHeader } from 'h3';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

// 复用统一认证/v2 公开错误白名单守卫包装下游业务服务
const handler = safeAuthEntry(v2PatchMe);
export default defineV2Handler((event, connection) => {
  // 写操作返回最新个人资料，禁用客户端及代理缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return handler(event, connection);
});
