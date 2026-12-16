// 候选 AI 能力共用的访问令牌与数据库会话实时核验模块。
// 上游被频道摘要、群组知识文档读写及受保护文档问答等入口调用；
// 核心流程为：先本地校验 Access JWT 签名与时效，再在只读或写事务中回查 Oracle 确认会话未撤销且用户处于活跃状态。
// 不变量：底层数据库异常折叠为服务不可用，所有令牌或会话失效统一返回 401 以避免泄露失败细节。

use crate::{
    auth::{sessions::NativeState, TokenKind},
    db::{oracle::DbError, pool::OraclePool},
    httpx::errors::ApiError,
};

/// 查询活跃用户对应的有效未撤销会话，要求会话 ID、Access JTI 与过期时间全部匹配。
const SESSION: &str = "
    SELECT 1
    FROM n_auth_sessions s
    JOIN n_users u ON u.user_id=s.user_id AND u.is_active=1 AND u.status='active'
    WHERE s.user_id=:actor_id AND s.session_id=:session_id AND s.access_jti=:access_jti
      AND s.revoked_at IS NULL AND s.access_token_expires_at > CURRENT_TIMESTAMP";

/// 已通过 JWT 验签的轻量会话凭据，供后续数据库事务反复核验实时有效性。
#[derive(Clone)]
pub struct Session {
    /// 当前认证用户 ID。
    pub user_id: u64,
    /// 数据库会话主键标识。
    session_id: String,
    /// Access Token 唯一标识（JTI），用于防止已吊销或已轮换令牌继续使用。
    jti: String,
}

/// 校验 Access JWT 的签名、令牌类型与当前时间戳有效性，并提取会话凭据。
pub(super) fn claims(state: &NativeState, token: &str) -> Result<Session, ApiError> {
    let claims = state
        .codec
        .verify(token, TokenKind::Access, (state.clock)())
        .map_err(|_| denied())?;
    Ok(Session {
        user_id: claims.user_id,
        session_id: claims.session_id,
        jti: claims.jti,
    })
}

/// 在已打开的 Oracle 连接上同步核验会话是否依然有效且未被撤销。
pub(super) fn active(connection: &oracle::Connection, claims: &Session) -> Result<bool, DbError> {
    // 防止 u64 用户 ID 溢出 i64 导致绑定异常。
    let actor_id = i64::try_from(claims.user_id).map_err(|_| DbError::SchemaNotReady)?;
    let mut rows = connection.query_named(
        SESSION,
        &[
            ("actor_id", &actor_id),
            ("session_id", &claims.session_id),
            ("access_jti", &claims.jti),
        ],
    )?;
    Ok(rows.next().transpose()?.is_some())
}

/// 异步在连接池中开启只读事务核验会话实时状态；连接/查询失败折算为 503，会话失效返回 401。
pub(super) async fn current(pool: &OraclePool, claims: &Session) -> Result<(), ApiError> {
    let claims = claims.clone();
    let active = pool
        .run_blocking(move |connection| {
            // 强制只读事务，确保鉴权查询不产生隐式写锁并获得一致快照读。
            connection.execute("SET TRANSACTION READ ONLY", &[])?;
            active(connection, &claims)
        })
        .await
        .map_err(|_| super::translation::unavailable())?;
    if !active {
        return Err(denied());
    }
    Ok(())
}

/// 构造统一的 401 未授权错误，屏蔽签名错误、过期与主动吊销之间的差异。
pub(super) fn denied() -> ApiError {
    ApiError::unauthorized("Session is invalid or expired")
}
