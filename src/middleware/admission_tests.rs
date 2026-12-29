use super::*;
use crate::auth::login::resolve_ip;
use axum::{
    extract::ConnectInfo,
    http::{Extensions, HeaderMap},
};
use axum::{routing::get, Extension, Router};
use http_body_util::BodyExt;
use serde_json::Value;
use std::net::SocketAddr;
use tower::ServiceExt;

const TIERS: [(&str, &str, Tier, u32, u32); 5] = [
    ("POST", "/api/v2/auth/tokens", Tier::Auth, 10, 60),
    ("POST", "/api/v2/ai/media/describe", Tier::Ai, 10, 60),
    ("POST", "/api/v2/media/private", Tier::Transfer, 10, 60),
    ("POST", "/api/v2/posts", Tier::Write, 40, 10),
    ("GET", "/api/v2/posts", Tier::Read, 100, 10),
];

async fn offline_call(method: &str, path: &str, result: Option<Reservation>) -> Response {
    use axum::{middleware, routing::any};
    let (path, query) = path
        .split_once('?')
        .unwrap_or((path, "token=never-reflect"));
    let app = Router::new()
        .route(path, any(|| async { StatusCode::ACCEPTED }))
        .route_layer(middleware::from_fn(admit))
        .layer(middleware::from_fn(crate::middleware::cache::api_no_store))
        .layer(middleware::from_fn_with_state(
            crate::config::env::AppConfig::for_test(),
            crate::middleware::security_headers::security_headers,
        ))
        .layer(middleware::from_fn(
            crate::middleware::request_id::request_id,
        ));
    let mut request = Request::builder()
        .method(method)
        .uri(format!("{path}?{query}"))
        .header("x-request-id", "fixture:1")
        .body(Body::empty())
        .unwrap();
    if let Some(value) = result {
        request.extensions_mut().insert(value);
    }
    app.oneshot(request).await.unwrap()
}

#[tokio::test]
async fn all_tiers_reject_before_dispatch_and_round_up_retry_after() {
    for (method, path, tier, limit, seconds) in TIERS {
        assert_eq!(Tier::classify(&method.parse().unwrap(), path), Some(tier));
        assert_eq!((tier.defaults().1, tier.defaults().2), (limit, seconds));
        let result = Reservation {
            admitted: false,
            remaining: 0,
            ttl: 1_001,
        };
        let response = offline_call(method, path, Some(result)).await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            response.headers()["ratelimit-limit"].to_str().unwrap(),
            limit.to_string()
        );
        assert_eq!(response.headers()["ratelimit-remaining"], "0");
        assert_eq!(response.headers()["ratelimit-reset"], "2");
        assert_eq!(response.headers()["retry-after"], "2");
        assert_eq!(response.headers()["x-request-id"], "fixture:1");
        assert!(response.headers().contains_key("traceparent"));
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["data"]["code"], 42901);
        assert_eq!(body["url"], path);
    }
}

#[tokio::test]
async fn unavailable_store_closes_sensitive_tiers_and_degrades_the_rest() {
    for (method, path, tier, _, _) in TIERS {
        let response = offline_call(method, path, None).await;
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["referrer-policy"], "same-origin");
        assert!(!response.headers().contains_key("ratelimit-remaining"));
        if matches!(tier, Tier::Auth | Tier::Ai) {
            assert_eq!(response.headers()["retry-after"], "1");
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["statusCode"], 503);
            assert_eq!(body["data"]["code"], 50301);
            assert_eq!(body["url"], path);
            assert!(!body.to_string().contains("never-reflect"));
        } else {
            assert!(!response.headers().contains_key("retry-after"));
            assert_eq!(response.status(), StatusCode::ACCEPTED);
        }
    }
    let callback = offline_call("GET", "/api/v2/auth/oauth/github/callback", None).await;
    assert_eq!(callback.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(callback.headers()["referrer-policy"], "no-referrer");
}

#[tokio::test]
async fn shared_rate_limit_policy_vectors() {
    let policy: Value = serde_json::from_str(include_str!(
        "../../contracts/requirements/rate-limit-policy-v1.json"
    ))
    .unwrap();
    let cases = policy["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 25);
    for case in cases {
        let input = &case["input"];
        let expected = &case["expect"];
        let (method, uri) = request(case);
        let tier = Tier::classify(&method.parse().unwrap(), uri).unwrap();
        let (name, limit, seconds) = tier.defaults();
        let config = &policy["tiers"][name];
        assert_eq!(expected["tier"], name, "{case}");
        assert_eq!(config["limit"], limit);
        assert_eq!(config["windowSeconds"], seconds);
        assert_eq!(
            tier.fail_closed(),
            config["redisUnavailable"] == "fail-closed"
        );

        let reservation = match input["redis"].as_str() {
            Some("missing" | "command-error" | "disconnected") => None,
            Some("invalid-reply") => Admission::decode_reply(limit, 2, 0, 500),
            Some(other) => panic!("unknown failure: {other}"),
            None => match input["ttlMs"].as_i64() {
                Some(ttl) => Admission::decode_reply(limit, 0, 0, ttl),
                None => Admission::decode_reply(
                    limit,
                    1,
                    i64::from(limit - 1),
                    i64::from(seconds) * 1000,
                ),
            },
        };
        let response = offline_call(method, uri, reservation).await;
        let dispatched = response.status() == StatusCode::ACCEPTED;
        assert_eq!(
            dispatched,
            expected["dispatch"]
                .as_bool()
                .unwrap_or(expected["status"].is_null()),
            "{case}"
        );
        let retry = response
            .headers()
            .get("retry-after")
            .map(|v| v.to_str().unwrap().parse::<u64>().unwrap());
        assert_eq!(retry, expected["retryAfterSeconds"].as_u64(), "{case}");
        for key in ["ratelimit-limit", "ratelimit-remaining", "ratelimit-reset"] {
            assert_eq!(
                response.headers().contains_key(key),
                input["redis"].is_null()
            );
        }
        if input["redis"].is_null() {
            assert_eq!(
                response.headers()["ratelimit-limit"].to_str().unwrap(),
                limit.to_string()
            );
        }
        if !dispatched {
            assert_eq!(expected["status"], response.status().as_u16(), "{case}");
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            if let Some(len) = expected["bodyBytes"].as_u64() {
                assert_eq!(bytes.len() as u64, len);
            } else {
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(body["data"]["code"], expected["code"]);
                assert_eq!(body["data"].get("data"), Some(&Value::Null));
                assert_eq!(body["data"].get("meta"), Some(&Value::Null));
            }
        }
    }
}

#[test]
fn sensitive_aliases_and_session_exceptions_keep_their_buckets() {
    for (method, path, expected) in [
        (Method::PATCH, "users/me/email", Tier::Auth),
        (Method::POST, "users/me/two-factor/setup", Tier::Auth),
        (Method::DELETE, "users/me/two-factor", Tier::Auth),
        (Method::DELETE, "auth/tokens/current", Tier::Write),
        (Method::GET, "auth/sessions", Tier::Read),
        (Method::POST, "users/me/ai-provider/test", Tier::Ai),
        (Method::POST, "ai/translate", Tier::Ai),
        (Method::POST, "ai/posts/{id}/summarize", Tier::Ai),
        (Method::POST, "ai/chat/channels/{id}/digest", Tier::Ai),
        (Method::POST, "ai/conversations/{id}/generate", Tier::Ai),
        (Method::POST, "ai/conversations//generate", Tier::Write),
        (Method::POST, "ai/conversations/1/2/generate", Tier::Write),
        (
            Method::POST,
            "media/uploads/{upload_id}/complete",
            Tier::Transfer,
        ),
        (Method::PUT, "users/me/avatar", Tier::Transfer),
    ] {
        assert_eq!(
            Tier::classify(&method, &format!("/api/v2/{path}")),
            Some(expected)
        );
    }
}

fn cases() -> Vec<Value> {
    let source = include_str!("../../contracts/scenarios/b0-1-rate-limit.json");
    let vectors: Value = serde_json::from_str(source).unwrap();
    vectors["cases"].as_array().unwrap().clone()
}

fn request(case: &Value) -> (&str, &str) {
    case["input"]["request"]
        .as_str()
        .unwrap()
        .split_once(' ')
        .unwrap()
}

#[test]
fn shared_route_budgets_and_exclusions() {
    for case in cases() {
        let Some(expected) = case["expect"]["tier"].as_str() else {
            continue;
        };
        let (method, uri) = request(&case);
        let path = uri.split('?').next().unwrap().replace("/c1/", "/{id}/");
        let tier = Tier::classify(&method.parse().unwrap(), &path).unwrap();
        let (name, limit, seconds) = tier.defaults();
        assert_eq!(name, expected);
        assert_eq!(case["expect"]["limit"], limit);
        assert_eq!(case["expect"]["windowSeconds"], seconds);
    }
    for path in [
        "/api/ready",
        "/metrics",
        "/_ws",
        "/api/v2/integrations/sentiment-flow/{*path}",
    ] {
        assert_eq!(Tier::classify(&Method::POST, path), None);
    }
    assert_eq!(Tier::classify(&Method::OPTIONS, "/api/v2/media"), None);
    assert_eq!(
        Tier::classify(&Method::GET, "/api/v2/users/me/two-factor"),
        Some(Tier::Read)
    );
}

#[test]
fn socket_and_trusted_proxy_use_canonical_addresses() {
    let mut headers = HeaderMap::new();
    let mut ext = Extensions::new();
    ext.insert(ConnectInfo(
        "[::ffff:192.0.2.8]:1234".parse::<SocketAddr>().unwrap(),
    ));
    headers.insert(
        "x-forwarded-for",
        "2001:0DB8::1, 192.0.2.1".parse().unwrap(),
    );
    assert_eq!(resolve_ip(&headers, &ext, false), "192.0.2.8");
    assert_eq!(resolve_ip(&headers, &ext, true), "2001:db8::1");
    headers.insert("x-forwarded-for", "arbitrary".parse().unwrap());
    assert_eq!(resolve_ip(&headers, &ext, true), "192.0.2.8");
    assert_eq!(resolve_ip(&headers, &Extensions::new(), true), "unknown");
}

#[tokio::test]
async fn rejection_matches_wire_vectors() {
    for case in cases()
        .into_iter()
        .filter(|c| matches!(c["id"].as_str(), Some("tier-rejection" | "head-rejection")))
    {
        let (method, path) = request(&case);
        let mut res = rejection(&method.parse().unwrap(), path);
        let ttl = case["input"]["ttlMs"].as_u64().unwrap();
        budget_headers(&mut res, false, 100, 0, ttl);
        assert_eq!(res.status(), 429);
        for (name, value) in case["expect"]["headers"].as_object().unwrap() {
            assert_eq!(res.headers()[name].to_str().unwrap(), value.to_string());
        }
        let body = res.into_body().collect().await.unwrap().to_bytes();
        if method == "HEAD" {
            assert!(body.is_empty());
            continue;
        }
        let outer: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(outer["url"], path);
        assert_eq!(outer["statusCode"], 429);
        assert_eq!(outer["error"].as_bool(), Some(true));
        let data = &outer["data"];
        assert_eq!(data["code"], 42901);
        assert!(!data["message"].as_str().unwrap().is_empty());
        assert_eq!(data.as_object().unwrap().len(), 4);
        assert_eq!(data.get("data"), Some(&Value::Null));
        assert_eq!(data.get("meta"), Some(&Value::Null));
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires a dedicated, empty Redis instance at B01_TEST_REDIS_SOCKET"]
async fn redis_window_routes_and_concurrency() {
    let socket = std::env::var("B01_TEST_REDIS_SOCKET").expect("dedicated empty Redis Unix socket");
    let client = redis::Client::open(format!("unix://{socket}")).unwrap();
    let store = Admission::new(client.clone()).unwrap();
    let mut jobs = tokio::task::JoinSet::new();
    let race = cases()
        .into_iter()
        .find(|case| case["id"] == "shared-race")
        .unwrap();
    let backends = race["input"]["parallelPerBackend"].as_object().unwrap();
    for count in backends.values() {
        let instance = Admission::new(client.clone()).unwrap();
        for _ in 0..count.as_u64().unwrap() {
            let instance = instance.clone();
            jobs.spawn(async move {
                instance
                    .reserve(Tier::Auth, "192.0.2.8")
                    .await
                    .unwrap()
                    .admitted
            });
        }
    }
    let mut accepted = 0;
    while let Some(job) = jobs.join_next().await {
        accepted += u32::from(job.unwrap());
    }
    assert_eq!(race["expect"]["admitted"], accepted);
    let mut conn = client.get_multiplexed_async_connection().await.unwrap();
    let key = "neko:v2:admission:1:read:unknown";
    use redis::AsyncCommands;
    let _: () = conn.pset_ex(key, 99, 4000).await.unwrap();
    let app = Router::new()
        .route("/api/v2/posts", get(|| async { "side effect" }))
        .route_layer(axum::middleware::from_fn(admit))
        .layer(Extension(store));
    let call = |method| {
        let request = Request::builder()
            .method(method)
            .uri("/api/v2/posts?q=unused");
        app.clone().oneshot(request.body(Body::empty()).unwrap())
    };
    let last = call("GET").await.unwrap();
    assert_eq!(last.status(), 200);
    assert_eq!(last.headers()["ratelimit-remaining"], "0");
    for method in ["GET", "HEAD"] {
        let denied = call(method).await.unwrap();
        assert_eq!(denied.status(), 429);
        let reset = &denied.headers()["ratelimit-reset"];
        let seconds: u64 = reset.to_str().unwrap().parse().unwrap();
        assert!((1..=4).contains(&seconds));
        assert_eq!(&denied.headers()["retry-after"], reset);
    }
    let used: u32 = redis::cmd("GET")
        .arg(key)
        .query_async(&mut conn)
        .await
        .unwrap();
    assert_eq!(used, 100);
    let _: bool = conn.pexpire(key, 5).await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    let fresh = call("GET").await.unwrap();
    assert_eq!(fresh.headers()["ratelimit-remaining"], "99");
}
