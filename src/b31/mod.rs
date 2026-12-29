//! B3.1 routes (enabled by default; set RUST_B31_ENABLE=0 to disable).

pub mod async_exports;
pub mod lists_threads;
pub mod oracle_store;
pub(crate) mod alerts;
pub(crate) mod push_outbox;
pub mod push_prefs;

use crate::auth::sessions::NativeState;
use crate::httpx::{errors::ApiError, response::V2Response};
use axum::{http::StatusCode, Json, Router};
use oracle_store::{B31OracleOp, B31OracleOutcome};
use serde_json::Value;

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "服务暂不可用")
}

fn require_json(outcome: B31OracleOutcome) -> Result<Json<V2Response<Value>>, ApiError> {
    match outcome {
        B31OracleOutcome::Json(result) => Ok(Json(V2Response::ok(result?))),
        _ => Err(unavailable()),
    }
}

async fn execute_json(state: &NativeState, op: B31OracleOp) -> Result<Json<V2Response<Value>>, ApiError> {
    let outcome = state.repository.run_b31_oracle(op).await.map_err(|_| unavailable())?;
    require_json(outcome)
}

pub fn enabled() -> bool {
    std::env::var("RUST_B31_ENABLE").as_deref() != Ok("0")
}

pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    push_prefs::router()
        .merge(lists_threads::router())
        .merge(async_exports::router())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_persistence_is_not_an_empty_success() {
        for outcome in [
            B31OracleOutcome::Fallback,
            B31OracleOutcome::Binary(Ok(("text/plain".into(), vec![]))),
        ] {
            assert!(matches!(require_json(outcome),
                Err(error) if error.status() == StatusCode::SERVICE_UNAVAILABLE));
        }
        assert!(matches!(
            require_json(B31OracleOutcome::Json(Err(ApiError::not_found("missing")))),
            Err(error) if error.status() == StatusCode::NOT_FOUND
        ));
        assert!(require_json(B31OracleOutcome::Json(Ok(serde_json::json!([])))).is_ok());
    }
}
