use crate::{
    auth::{sessions::NativeState, TokenKind},
    db::{oracle::DbError, pool::OraclePool},
    httpx::errors::ApiError,
};

const SESSION: &str = "
    SELECT 1
    FROM n_auth_sessions s
    JOIN n_users u ON u.user_id=s.user_id AND u.is_active=1 AND u.status='active'
    WHERE s.user_id=:actor_id AND s.session_id=:session_id AND s.access_jti=:access_jti
      AND s.revoked_at IS NULL AND s.access_token_expires_at > CURRENT_TIMESTAMP";

#[derive(Clone)]
pub(super) struct Session {
    pub user_id: u64,
    session_id: String,
    jti: String,
}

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

pub(super) fn active(connection: &oracle::Connection, claims: &Session) -> Result<bool, DbError> {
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

pub(super) async fn current(pool: &OraclePool, claims: &Session) -> Result<(), ApiError> {
    let claims = claims.clone();
    let active = pool
        .run_blocking(move |connection| {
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

pub(super) fn denied() -> ApiError {
    ApiError::unauthorized("Session is invalid or expired")
}
