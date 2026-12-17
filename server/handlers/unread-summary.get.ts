// 全维度未读汇总同步路由处理器（GET /api/v2/sync/unread-summary）。
// 职责：强制私有禁缓存、校验登录态并严格拒绝任何查询参数与请求体载荷，
// 绕过通用 GET/SELECT 缓存直连 Oracle 执行单 SCN 快照采样（`sampleUnreadSummary`），
// 账号停用返回 403，连接或采样故障统一收敛为 503。
import { defineEventHandler, getRequestURL, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import { getOracleConnection } from '../utils/oracle';
import { v2ServiceUnavailable } from '../utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2Forbidden, v2Ok } from '../utils/v2';
import { sampleUnreadSummary } from '../services/v2/unread-summary';

/**
 * 严格拒绝 GET 请求携带的任何查询参数或非空请求体：
 * 除检查 URL 参数与 `Content-Length` 外，对分块传输或 HTTP/2+ 请求以流式迭代方式探测首个非空字节块，
 * 避免无界缓存恶意载荷造成内存放大。
 */
async function rejectParameters(event: H3Event) {
  if (getRequestURL(event).searchParams.size) v2BadRequest();
  const req = event.node.req;
  if (Number(req.headers['content-length']) > 0) v2BadRequest();
  // H3's JSON body helper only accepts methods with payload semantics. Inspect
  // the raw stream without accumulating a potentially unbounded chunked body.
  if (req.headers['transfer-encoding'] || req.httpVersionMajor >= 2) {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      // 一旦读到任意有效字节立即排空流并拒绝请求，防止连接复用异常
      if (chunk.length) { req.resume(); v2BadRequest(); }
    }
  }
}

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  await rejectParameters(event);
  // Deliberately acquire outside the generic GET and Oracle SELECT caches.
  // 直接获取独立连接以保障实时 SCN 一致性，建连或采样异常均按 503 收口
  const db = await getOracleConnection().catch(v2ServiceUnavailable);
  let denied = false;
  try {
    const sample = await sampleUnreadSummary(db, userId).catch(v2ServiceUnavailable);
    // 采样返回 null 代表账号已停用或不可用，标记 `denied` 并返回 403
    if (!sample) { denied = true; return v2Forbidden(); }
    return v2Ok(sample);
  } finally {
    // 若已确认因账号状态拒绝访问（403），则不让归还连接异常覆盖 403 响应
    try { await db.close(); } catch { if (!denied) v2ServiceUnavailable(); }
  }
});
