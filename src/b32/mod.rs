//! B3.2 opt-in public OG/SEO meta & backend-isolated strong ETag.

pub(crate) mod og_etag;

use crate::auth::sessions::CorsPolicy;
use axum::Router;

pub(crate) fn router(cors: CorsPolicy) -> Router {
    if !og_etag::enabled() {
        return Router::new();
    }
    og_etag::router(cors)
}
