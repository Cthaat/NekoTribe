// 多登录方式（GitHub OAuth、Passkey 等）共用的会话校验与登录方式兜底判定工具。
// 上游供绑定、查询与解绑处理器调用，确保在 HTTP 入口及事务临界区内均能验证会话活性，
// 并在解绑某一种登录凭据前准确判断账号是否仍保留本地密码等可用方式。

use crate::{
    auth::{
        session_repository::TOUCH_SQL,
        sessions::{access_token, NativeState},
        TokenClaims, TokenKind,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::Transaction,
        value::DbValue,
    },
    httpx::errors::ApiError,
};
use http::HeaderMap;
use std::sync::OnceLock;

/// 从 HTTP 请求头解析并校验 Access Token，随后通过仓储 `touch` 确认持久化会话未被吊销。
pub(super) async fn access_claims(
    state: &NativeState,
    headers: &HeaderMap,
) -> Result<TokenClaims, ApiError> {
    let token = access_token(headers);
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("请先登录"))?;
    // 仅当数据库会话表存在匹配的未吊销会话并刷新活跃时间（影响 1 行）时放行。
    if state.repository.touch(&claims).await.unwrap_or_default() != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    Ok(claims)
}

/// 在当前数据库事务内复用 `TOUCH_SQL` 校验会话是否依然有效，防止并发登出后仍完成敏感绑定/解绑。
pub(super) fn active_session(tx: &impl Transaction, claims: &TokenClaims) -> Result<bool, DbError> {
    let binds = BindMap::from([
        ("user_id".into(), DbValue::I64(claims.user_id as i64)),
        (
            "session_id".into(),
            DbValue::String(claims.session_id.clone()),
        ),
        ("access_jti".into(), DbValue::String(claims.jti.clone())),
    ]);
    Ok(tx.execute(TOUCH_SQL, binds)? == 1)
}

/// 判断用户行中的 `PASSWORD_HASH` 是否符合有效密码哈希契约，用于解绑第三方凭据时判断是否保留密码登录能力。
pub(super) fn has_password(owner: &DbRow) -> bool {
    static PASSWORD: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = PASSWORD.get_or_init(|| {
        regex::Regex::new(crate::auth::passkey::password_hash_pattern())
            .expect("synchronized password hash pattern")
    });
    owner
        .get("PASSWORD_HASH")
        .and_then(DbValue::as_str)
        .is_some_and(|hash| pattern.is_match(hash))
}

/// 判断数据库异常是否为 Oracle `ORA-00942`（表或视图不存在），供可选扩展凭据表尚未初始化时安全降级。
pub(super) fn missing_table(error: &DbError) -> bool {
    matches!(error, DbError::Oracle(err) if err.db_error().is_some_and(|detail| detail.code() == 942))
}
