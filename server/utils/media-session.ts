// 媒体访问与上传场景的会话鉴权工具：通过独立 Oracle 连接实时核验令牌会话与账号状态，
// 防止已吊销会话或被停用账号访问受保护媒体资源，同时刷新活跃会话的访问时间戳。
import type oracledb from 'oracledb';
import { touchActiveSession } from './auth-session';
import { v2One, v2Unauthorized, v2Forbidden, v2Throw } from './v2';

/**
 * 校验媒体请求的访问令牌会话是否有效且账号处于激活状态。
 * - `acquire`: 延迟获取 Oracle 连接的工厂函数，获取失败统一抛出 503。
 * - `claims`: 已验签的 v2 访问令牌载荷（需包含 `userId`、`sessionId`、`jti`）。
 * - 副作用：鉴权通过后刷新 `n_auth_sessions` 活跃时间，并在 `finally` 中安全关闭连接。
 */
export async function authorizeMediaSession(acquire:()=>Promise<oracledb.Connection>, claims:V2AuthPayload) {
  // 连接获取失败不暴露底层数据库细节，统一转换为 503 服务暂不可用
  const db=await acquire().catch(()=>v2Throw(503,'服务暂不可用'));
  // 标记是否已因业务鉴权失败触发 401/403，避免 finally 中关闭连接异常覆盖原始鉴权错误
  let denied=false;
  try {
    const binds={userId:claims.userId,sessionId:claims.sessionId!,accessJti:claims.jti!};
    // 联表校验会话未被吊销、访问令牌未过期且与当前 access_jti 一致，同时读取账号启用状态
    const account=await v2One(db,`SELECT u.status,u.is_active FROM n_auth_sessions s JOIN n_users u ON u.user_id=s.user_id
      WHERE s.user_id=:userId AND s.session_id=:sessionId AND s.access_jti=:accessJti
      AND s.revoked_at IS NULL AND s.access_token_expires_at>CURRENT_TIMESTAMP`,binds)
      .catch(()=>v2Throw(503,'服务暂不可用'));
    if(!account) {denied=true; return v2Unauthorized();}
    // 账号被封禁、注销或停用时拒绝媒体访问
    if(account.STATUS!=='active' || Number(account.IS_ACTIVE)!==1) {denied=true; return v2Forbidden();}
    // 原子更新会话最后活跃时间，若并发期间会话失效则按未认证处理
    const active=await touchActiveSession(db,{userId:claims.userId,sessionId:claims.sessionId!,jti:claims.jti!})
      .catch(()=>v2Throw(503,'服务暂不可用'));
    if(!active) {denied=true; v2Unauthorized();}
  } finally {
    // 仅在业务流程未明确拒绝时，才将连接释放失败上报为 503
    try { await db.close(); } catch { if (!denied) v2Throw(503,'服务暂不可用'); }
  }
}
