/**
 * 数据库活跃会话核验与访问时间续活工具。
 * 结合 `n_auth_sessions` 与 `n_users` 校验访问令牌对应的持久化会话是否未吊销、未过期且所属账号处于启用状态，
 * 供认证中间件和需要校验实时会话有效性的路由调用。
 */
import type oracledb from 'oracledb';

/** 公共 SQL 片段：要求会话关联的账号仍启用且状态为 `active`，防止停用/封禁账号继续使用未过期令牌 */
export const ACTIVE_SESSION_ACCOUNT_SQL = `EXISTS (
  SELECT 1 FROM n_users u
  WHERE u.user_id = n_auth_sessions.user_id
    AND u.is_active = 1 AND u.status = 'active'
)`;

/** 访问令牌中用于核验持久化会话记录的最小声明字段 */
export interface AccessSessionClaims {
  userId: number;
  sessionId: string;
  jti: string;
}

/** 复用条件：同时绑定用户、会话、当前 access_jti，且会话未吊销、未过期、账号活跃 */
const activeSessionWhere = `user_id = :userId AND session_id = :sessionId AND access_jti = :accessJti
       AND revoked_at IS NULL AND access_token_expires_at > CURRENT_TIMESTAMP
       AND ${ACTIVE_SESSION_ACCOUNT_SQL}`;

/**
 * 只读检查指定访问令牌对应的会话在数据库中是否依然有效（不产生写操作）。
 * 仅当精确命中 1 条有效会话记录时返回 `true`。
 */
export async function readActiveSession(
  connection: oracledb.Connection, claims: AccessSessionClaims
): Promise<boolean> {
  const { rows } = await connection.execute(
    `SELECT 1 FROM n_auth_sessions WHERE ${activeSessionWhere}`,
    { userId: claims.userId, sessionId: claims.sessionId, accessJti: claims.jti }
  );
  return rows?.length === 1;
}

/**
 * 原子校验会话有效性并刷新 `last_accessed_at` 为当前数据库时间戳（立即提交）。
 * 通过 `rowsAffected === 1` 同时完成鉴权判定与活跃度记录。
 */
export async function touchActiveSession(
  connection: oracledb.Connection,
  claims: AccessSessionClaims
): Promise<boolean> {
  const result = await connection.execute(
    `UPDATE n_auth_sessions
     SET last_accessed_at = CURRENT_TIMESTAMP
     WHERE ${activeSessionWhere}`,
    { userId: claims.userId, sessionId: claims.sessionId, accessJti: claims.jti },
    { autoCommit: true }
  );
  return result.rowsAffected === 1;
}
