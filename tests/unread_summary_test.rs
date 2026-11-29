use axum::{body::Body, http::Request, Router};
use http_body_util::BodyExt;
use nekotribe_backend::{
    auth::{
        session_repository::{OracleSessions, SessionExecutor, TOUCH_SQL},
        sessions::{build_native_router, CorsPolicy, SessionStoreError, StoreFuture},
        TokenCodec,
    },
    db::{oracle::BindMap, row::DbRow, value::DbValue},
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

#[derive(Default)]
struct Store {
    account: Mutex<Option<DbRow>>,
    lookups: Mutex<Vec<BindMap>>,
}

struct Executor(Arc<Store>);
impl SessionExecutor for Executor {
    fn preflight(&self, _: &'static str) -> StoreFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
    fn execute(&self, sql: &'static str, _: BindMap) -> StoreFuture<'_, u64> {
        assert_eq!(
            sql, TOUCH_SQL,
            "only the authenticated session may be touched"
        );
        Box::pin(async { Ok(1) })
    }
    fn query(&self, sql: &'static str, binds: BindMap) -> StoreFuture<'_, Vec<DbRow>> {
        assert_eq!(sql, include_str!("../src/unread_summary.sql"));
        self.0.lookups.lock().unwrap().push(binds);
        let rows = self.0.account.lock().unwrap().clone().into_iter().collect();
        Box::pin(async move { Ok(rows) })
    }
}

async fn get(app: &Router, suffix: &str, token: &str, body: &'static str) -> (u16, Value) {
    let request = Request::builder()
        .uri(format!("/api/v2/sync/unread-summary{suffix}"))
        .header("authorization", format!("Bearer {token}"))
        .header("accept", "application/json")
        .body(Body::from(body))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap())
}

// This integration test has its own process; the draft switch never affects other suites.
#[tokio::test(flavor = "current_thread")]
async fn unread_route_uses_one_authorized_read_and_reopens_policy() {
    let dir = std::env::temp_dir().join(format!("nekotribe-summary-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("admins");
    std::fs::write(&path, " Admin, alice ").unwrap();
    std::env::set_var("NEKOTRIBE_B12_UNREAD_SUMMARY", "1");
    std::env::set_var("NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE", &path);
    let store = Arc::new(Store::default());
    let fixture: Value =
        serde_json::from_str(include_str!("../contracts/scenarios/auth-tokens.json")).unwrap();
    let token = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "access-hs256")
        .unwrap()["token"]
        .as_str()
        .unwrap();
    let codec = TokenCodec::new(
        fixture["keys"]["access"].as_str().unwrap().as_bytes(),
        fixture["keys"]["refresh"].as_str().unwrap().as_bytes(),
    )
    .unwrap();
    let app = build_native_router(
        codec,
        Arc::new(OracleSessions {
            executor: Executor(store.clone()),
        }),
        CorsPolicy::default(),
        Arc::new(|| 1_700_000_000),
    )
    .layer(axum::Extension(
        nekotribe_backend::ai::conversation_http::ModerationSettings {
            allow_all: "true".into(),
            accounts: "aLiCe,AdMiN".into(),
        },
    ));
    let columns = [
        "NOTIFICATIONS_UNREAD",
        "DM_UNREAD",
        "CHANNEL_UNREAD",
        "MENTIONS_UNREAD",
        "GROUP_INVITES_PENDING",
        "MODERATION_PENDING",
    ];
    let mut row: DbRow = columns
        .iter()
        .zip([3, 1, 0, 1, 1, 0])
        .map(|(k, v)| (k.to_string(), DbValue::I64(v)))
        .collect();
    row.insert(
        "UPDATED_AT".into(),
        DbValue::String("2026-11-29T00:00:00.000Z".into()),
    );
    *store.account.lock().unwrap() = Some(row);
    let (status, first) = get(&app, "", token, "").await;
    assert_eq!(status, 200);
    assert_eq!(first["meta"], Value::Null);
    assert_eq!(
        first["data"],
        json!({"notifications_unread":3,"dm_unread":1,"channel_unread":0,
        "mentions_unread":1,"group_invites_pending":1,"moderation_pending":0,"updated_at":"2026-11-29T00:00:00.000Z"})
    );
    std::fs::write(&path, "alice,bob").unwrap();
    let (status, error) = get(&app, "", token, "").await;
    assert_eq!(status, 503);
    assert_eq!(error["data"]["code"], 50301);
    assert!(error["data"]["data"].is_null());
    assert_eq!(
        store.lookups.lock().unwrap().len(),
        1,
        "no query with extra grants"
    );
    std::fs::write(&path, "alice").unwrap();
    assert_eq!(get(&app, "", token, "").await.0, 200);
    std::fs::write(&path, "").unwrap();
    assert_eq!(get(&app, "", token, "").await.0, 200);
    {
        let calls = store.lookups.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0]["viewer"], DbValue::I64(42));
        assert_eq!(
            calls[0]["admins"],
            DbValue::String(r#"["admin","alice"]"#.into())
        );
        assert_eq!(calls[1]["admins"], DbValue::String(r#"["alice"]"#.into()));
        assert_eq!(calls[2]["admins"], DbValue::String("[]".into()));
    }
    for (suffix, credential, body, expected) in [
        ("?user_id=9", token, "", 400),
        ("", token, "{}", 400),
        ("", "invalid", "", 401),
    ] {
        let (status, error) = get(&app, suffix, credential, body).await;
        assert_eq!(status, expected);
        assert_eq!(error["data"]["code"], i32::from(expected) * 100 + 1);
        assert!(error["data"]["data"].is_null());
    }
    store
        .account
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .remove("MENTIONS_UNREAD");
    assert_eq!(get(&app, "", token, "").await.1["data"]["code"], 50301);
    *store.account.lock().unwrap() = None;
    assert_eq!(get(&app, "", token, "").await.1["data"]["code"], 40301);
    std::fs::remove_file(&path).unwrap();
    assert_eq!(get(&app, "", token, "").await.1["data"]["code"], 50301);
    std::fs::remove_dir(dir).unwrap();
}
