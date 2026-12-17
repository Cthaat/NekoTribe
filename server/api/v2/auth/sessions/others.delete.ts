// DELETE /api/v2/auth/sessions/others 批量吊销除当前会话外的所有其他会话接口：
// 经 `defineV2Handler` 托管 Oracle 连接；同时基于原始 URL 路径段做防御性分流，
// 若静态路由因大小写或编码归一化匹配到非字面量 `'others'` 的单段 ID，则转交单会话吊销 `v2RevokeSession`。

import { v2RevokeOtherSessions, v2RevokeSession } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';

/** 会话管理路由固定前缀，用于核对客户端请求的原始末段标识。 */
const SESSIONS_PREFIX = '/api/v2/auth/sessions/';

/** 根据原始路径末段精确区分“吊销其他全部会话”与“吊销单个会话”两种语义。 */
export default defineV2Handler((event, connection) => {
  // 读取未归一化查询前的原始路径并裁去尾部多余斜杠
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const rawSegment = rawPath.startsWith(SESSIONS_PREFIX)
    ? rawPath.slice(SESSIONS_PREFIX.length).replace(/\/+$/, '')
    : '';
  // 若原始单段并非严格字面量 `'others'`（例如百分号编码或大小写变体），按单个会话 ID 交由下游校验吊销
  if (rawSegment && !rawSegment.includes('/') && rawSegment !== 'others') {
    return v2RevokeSession(event, connection, rawSegment);
  }
  return v2RevokeOtherSessions(event, connection);
});
