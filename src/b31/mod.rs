//! B3.1 opt-in routes (disabled unless RUST_B31_ENABLE=1).

pub mod async_exports;
pub mod lists_threads;
pub mod push_prefs;

use crate::auth::sessions::NativeState;
use axum::Router;

pub fn enabled() -> bool {
    std::env::var("RUST_B31_ENABLE").as_deref() == Ok("1")
}

pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    push_prefs::router()
        .merge(lists_threads::router())
        .merge(async_exports::router())
}
