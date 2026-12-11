use super::{http::router, protocol::CursorKey};
use crate::{
    auth::session_repository::OracleSessions, config::env::AppConfig, db::pool::OraclePool,
};
use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use http_body_util::BodyExt;
use serde_json::Value;
use std::sync::Arc;
use tower::ServiceExt;

fn config(
    active: Option<&str>,
    key: Option<&str>,
) -> Result<AppConfig, crate::config::env::ConfigError> {
    AppConfig::native_from_lookup(|k| {
        match k {
            "GLOBAL_SEARCH_ENABLED" => active,
            "SEARCH_CURSOR_KEY_B64URL" => key,
            "ACCESS_SECRET"
            | "REFRESH_SECRET"
            | "ORACLE_SERVICE_NAME"
            | "ORACLE_USER"
            | "ORACLE_PASSWORD" => Some("fixture"),
            "ORACLE_HOST" => Some("localhost"),
            _ => None,
        }
        .map(str::to_owned)
    })
}

#[test]
fn published_cursor_vectors_are_byte_compatible() {
    use super::protocol::Binding;
    use hmac::{Hmac, Mac};
    use sha2::{Digest, Sha256};

    // SHA-256 of the three public token strings in global-search.json at #130.
    let search = Binding {
        resource: "search",
        viewer: "guest".into(),
        term: "café<&",
        kind: "all",
        limit: 2,
    };
    let history = Binding {
        resource: "history",
        viewer: "42".into(),
        term: "",
        kind: "all",
        limit: 1,
    };
    let bytes: Vec<u8> = (0..32).collect();
    let key = CursorKey::parse(&URL_SAFE_NO_PAD.encode(&bytes)).unwrap();
    for (binding, payload, expected, canonical) in [
        (
            &search,
            r#"[1,"search","guest","café<&","all",2,["posts",0,"10"]]"#,
            "e74166d33c00d872add9eb87c9d34b4c757653fcd225cf8c7206959f9555b96f",
            true,
        ),
        (
            &history,
            r#"[1,"history","42","","all",1,["2026-11-28T12:00:00.123456Z","猫"]]"#,
            "65320d4243bbfa81a8d559e60630c8518f94684ef5c376b97ad7632210ee0b01",
            true,
        ),
        (
            &search,
            r#"[1,"search","guest","café\u003c&","all",2,["posts",0,"10"]]"#,
            "734d83464e883bcb2ef364be327f1be09e108add961c802d8adf210b6662ba8e",
            false,
        ),
    ] {
        let prefix = URL_SAFE_NO_PAD.encode(payload);
        let mut mac = Hmac::<Sha256>::new_from_slice(&bytes).unwrap();
        mac.update(prefix.as_bytes());
        let token = format!(
            "{}.{}",
            prefix,
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        );
        assert_eq!(hex::encode(Sha256::digest(token.as_bytes())), expected);
        let last = binding.consume(&key, &token).unwrap();
        if canonical {
            assert_eq!(binding.issue(&key, &last), token);
        }
    }
}
#[test]
fn deployment_key_is_required_only_on_opt_in() {
    assert!(config(None, None)
        .unwrap()
        .native
        .unwrap()
        .search_cursor
        .is_none());
    let canonical = URL_SAFE_NO_PAD.encode([0; 32]);
    assert!(config(Some("0"), Some(&canonical))
        .unwrap()
        .native
        .unwrap()
        .search_cursor
        .is_none());
    assert_eq!(
        config(None, Some(&canonical))
            .unwrap()
            .native
            .unwrap()
            .search_cursor,
        CursorKey::parse(&canonical)
    );
    assert!(config(None, Some("!")).is_err());
    for bad in [None, Some("!"), Some("AA"), Some(&format!("{canonical}="))] {
        assert!(config(Some("true"), bad).is_err());
    }
    assert_eq!(
        config(Some("true"), Some(&canonical))
            .unwrap()
            .native
            .unwrap()
            .search_cursor,
        CursorKey::parse(&canonical)
    );
}

#[test]
fn owner_deletion_requires_one_explicit_selector() {
    let selector = |raw: &str| {
        super::http::selector(
            &format!("/api/v2/users/me/search-history?{raw}")
                .parse()
                .unwrap(),
        )
    };
    assert_eq!(
        selector("q=%20Cafe%CC%81%20").unwrap().as_deref(),
        Some("café")
    );
    assert_eq!(selector("clear=true").unwrap(), None);
    for raw in [
        "",
        "clear=false",
        "user_id=2",
        "q=cat&clear=true",
        "clear=true&user_id=2",
    ] {
        assert!(selector(raw).is_err());
    }
}

#[tokio::test]
async fn rejects_before_storage_for_all_five_operations() {
    let key = URL_SAFE_NO_PAD.encode([0; 32]);
    let cfg = config(Some("true"), Some(&key)).unwrap();
    let opts = cfg.native.unwrap();
    let db = OraclePool::new(cfg.oracle);
    let app = router(
        opts.search_cursor,
        db.clone(),
        redis::Client::open("redis://localhost/").unwrap(),
        &opts.keys,
        Arc::new(OracleSessions { executor: db }),
        opts.cors,
    )
    .unwrap();
    for (method, path, code) in [
        (Method::GET, "/api/v2/search?q=%FF", 40001),
        (Method::GET, "/api/v2/search?q=x&q=y", 40001),
        (Method::GET, "/api/v2/search?q=x&cursor=foreign", 40001),
        (
            Method::GET,
            "/api/v2/search/suggestions?q=x&limit=51",
            40001,
        ),
        (Method::GET, "/api/v2/search/trending?window=3d", 40001),
        (Method::GET, "/api/v2/users/me/search-history", 40101),
        (
            Method::DELETE,
            "/api/v2/users/me/search-history?clear=true",
            40101,
        ),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            if code == 40101 {
                StatusCode::UNAUTHORIZED
            } else {
                StatusCode::BAD_REQUEST
            }
        );
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        let body: Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(body["statusCode"], code / 100);
        assert_eq!(body["error"], true);
        assert_eq!(body["data"]["code"], code);
        assert_eq!(body["data"]["data"], Value::Null);
    }
}
