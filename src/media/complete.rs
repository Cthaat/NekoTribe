use super::{
    completion_store::{self, Claim, Receipt},
    direct_upload::{actor, bad, body, down, ready, reply},
};
use crate::{
    auth::sessions::NativeState, db::pool::OraclePool, storage::local_http::LocalStorageConfig,
};
use axum::{
    body::Body,
    extract::{rejection::PathRejection, Path, State},
    http::Request,
    response::Response,
};

pub(crate) async fn complete(
    State(state): State<NativeState>,
    path: Result<Path<String>, PathRejection>,
    req: Request<Body>,
) -> Response {
    reply(
        async {
            let pool = req
                .extensions()
                .get::<OraclePool>()
                .cloned()
                .ok_or_else(down)?;
            let config = req
                .extensions()
                .get::<LocalStorageConfig>()
                .cloned()
                .ok_or_else(down)?;
            let user = actor(&state, &pool, req.headers()).await?;
            let Path(id) = path.map_err(|_| bad())?;
            let uuid = uuid::Uuid::parse_str(&id).map_err(|_| bad())?;
            if uuid.get_version_num() != 4
                || uuid.get_variant() != uuid::Variant::RFC4122
                || uuid.to_string() != id
            {
                return Err(bad());
            }
            let receipt: Receipt = body(req).await?;
            let fp = receipt.fingerprint()?;
            ready(&pool, false).await?;
            let count = receipt.parts.len() as u64;
            let policy = state.storage_urls.clone();
            let claim = pool
                .run_blocking(move |db| completion_store::claim(db, &id, user, fp, count, &policy))
                .await
                .map_err(|_| down())?;
            let session = match claim {
                Claim::Proceed(s) => s,
                Claim::Replay(v) => return Ok(v),
                Claim::Denied(e) => return Err(e),
            };
            let storage = config.s3.ok_or_else(down)?;
            let asset =
                match super::promotion::validate(&storage, &session, &receipt, &state.storage_urls)
                    .await
                {
                    Ok(asset) => asset,
                    Err(err) => {
                        // Known stale inventory may be replaced; bad content is terminal. Preserve uncertain provider state.
                        let target = match err.status().as_u16() {
                            400 => "rejected",
                            409 if !session.recovering => "open",
                            _ => return Err(err),
                        };
                        pool.run_blocking(move |db| {
                            completion_store::transition(db, &session, target)?;
                            db.commit()?;
                            Ok(())
                        })
                        .await
                        .map_err(|_| down())?;
                        return Err(err);
                    }
                };
            let policy = state.storage_urls;
            let job = session.clone();
            let value = pool
                .run_blocking(move |db| completion_store::finish(db, &job, &asset, &policy))
                .await
                .map_err(|_| down())?;
            // Only staging is disposable after this confirmed commit. Lifecycle covers interrupted cleanup.
            let _ = storage
                .control(&session.ns, reqwest::Method::DELETE, &[], None)
                .await;
            Ok(value)
        }
        .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_ordered_opaque_quoted_receipts_are_fingerprinted() {
        let parse = |v| serde_json::from_value::<Receipt>(v).unwrap().fingerprint();
        let p = |n: u64| serde_json::json!({"part_number":n,"etag":"\"example\""});
        assert!(parse(serde_json::json!({"parts":[p(2)]})).is_err());
        let ok = serde_json::json!({"parts":[{"part_number":1,"etag":"unquoted"}]});
        assert!(parse(ok).is_err());
        assert!(parse(serde_json::json!({"parts":[{"part_number":1,"etag":"\"é\""}]})).is_ok());
    }

    #[test]
    fn shared_object_identity_is_independent_of_provider_receipts() {
        use super::super::{direct_upload::Namespace, preview::variant_keys};
        let id = "123e4567-e89b-42d3-a456-426614174000";
        let prefix = format!("b13/v1/42/600123/{id}");
        for scope in ["public", "chat", "post"] {
            let ns = Namespace::new(42, 600123, id, scope, "media-eu.1".into()).unwrap();
            assert_eq!(ns.stage, format!("temp/{prefix}/source"));
            if scope == "public" {
                assert_eq!(ns.original, format!("posts/{prefix}/original"));
                assert_eq!(
                    variant_keys(&ns.original),
                    (
                        format!("posts/{prefix}/thumb.jpg"),
                        format!("posts/{prefix}/medium.jpg")
                    )
                );
            } else {
                assert!(!ns.public);
                assert_eq!(ns.original, format!("private/{scope}/{prefix}/original"));
            }
        }
        assert!(Namespace::new(0, 600123, id, "public", String::new()).is_err());
    }
}
