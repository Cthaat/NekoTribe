// DELETE /api/v2/auth/sessions/:id 吊销指定登录会话接口：
// 经 `defineV2Handler` 托管 Oracle 连接并委托 `v2RevokeSession`；
// 优先从原始请求 URL 截取未解码的单段会话 ID，防止路由参数自动解码改写原始编码格式，异常时再回退 `v2RouterParam`。

import { v2RevokeSession } from '~/server/services/v2/auth';
import { defineV2Handler, v2RouterParam } from '~/server/utils/v2';

/** 会话管理路由固定前缀，用于从原始路径中精确切分 `:id` 段。 */
const SESSIONS_PREFIX = '/api/v2/auth/sessions/';

/** 解析目标会话 ID 并委托 `v2RevokeSession` 校验归属后吊销该会话。 */
export default defineV2Handler((event, connection) => {
  // 剥离查询串后优先保留未经 H3 自动解码的原始路径段，保证非法编码字符可由下游严格拒绝
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const rawId = rawPath.startsWith(SESSIONS_PREFIX) ? rawPath.slice(SESSIONS_PREFIX.length) : '';
  // 仅当提取到不含子路径斜杠的单段原始 ID 时采用之，否则回退标准路由参数
  const sessionId = rawId && !rawId.includes('/') ? rawId : v2RouterParam(event, 'id');
  return v2RevokeSession(event, connection, sessionId);
});
