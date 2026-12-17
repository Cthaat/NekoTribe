use crate::{
    auth::{
        login::{js_trim, scalar},
        readiness,
    },
    db::{
        oracle::{bind_refs, bind_values, BindMap, DbError},
        row::{oracle_row_to_db_row, DbRow},
        tx::OracleTx,
        value::DbValue,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::response::IntoResponse;
use serde_json::Value;
use std::collections::BTreeMap;

const FIELDS: [&str; 5] = [
    "theme_mode",
    "font_size",
    "compact_mode",
    "motion_feel",
    "glass_intensity",
];

#[derive(Clone, Debug, Default)]
pub struct UiPreferencesPatch {
    pub fields: BTreeMap<String, DbValue>,
}

#[derive(Debug)]
pub enum UiPreferencesRead {
    Ready(Value),
    SchemaUnavailable,
    UserMissing,
    Missing,
}

pub fn parse(body: &Value) -> Result<UiPreferencesPatch, ApiError> {
    let body = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let mut result = UiPreferencesPatch::default();
    if let Some(value) = body.get("theme_mode") {
        let mode = js_trim(&scalar(Some(value))).to_owned();
        if !matches!(mode.as_str(), "light" | "dark" | "system") {
            return Err(ApiError::bad_request("theme_mode 参数错误"));
        }
        result
            .fields
            .insert("theme_mode".into(), DbValue::String(mode));
    }
    if let Some(value) = body.get("font_size") {
        let size = js_trim(&scalar(Some(value))).to_owned();
        if !matches!(size.as_str(), "small" | "normal" | "large") {
            return Err(ApiError::bad_request("font_size 参数错误"));
        }
        result
            .fields
            .insert("font_size".into(), DbValue::String(size));
    }
    if let Some(value) = body.get("compact_mode") {
        result.fields.insert(
            "compact_mode".into(),
            DbValue::BoolNumber(crate::notifications::read_flag(Some(value))),
        );
    }
    if let Some(value) = body.get("motion_feel") {
        let feel = js_trim(&scalar(Some(value))).to_owned();
        if !matches!(feel.as_str(), "crisp" | "silky" | "springy") {
            return Err(ApiError::bad_request("motion_feel 参数错误"));
        }
        result
            .fields
            .insert("motion_feel".into(), DbValue::String(feel));
    }
    if let Some(value) = body.get("glass_intensity") {
        let intensity = js_trim(&scalar(Some(value))).to_owned();
        if !matches!(intensity.as_str(), "standard" | "subtle") {
            return Err(ApiError::bad_request("glass_intensity 参数错误"));
        }
        result
            .fields
            .insert("glass_intensity".into(), DbValue::String(intensity));
    }
    Ok(result)
}

fn update_statement(user: i64, patch: &UiPreferencesPatch) -> Option<(String, BindMap)> {
    let mut clauses = Vec::new();
    let mut binds = BindMap::from([("user_id".into(), DbValue::I64(user))]);
    for field in FIELDS {
        if let Some(value) = patch.fields.get(field) {
            clauses.push(format!("{field} = :{field}"));
            binds.insert(field.into(), value.clone());
        }
    }
    if clauses.is_empty() {
        return None;
    }
    Some((
        format!(
            "UPDATE n_user_ui_preferences SET {}, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id",
            clauses.join(", ")
        ),
        binds,
    ))
}

fn normalize_enum<'a>(raw: &'a str, fallback: &'a str, allowed: &[&str]) -> &'a str {
    if allowed.contains(&raw) {
        raw
    } else {
        fallback
    }
}

fn map_row(row: &DbRow) -> Value {
    use crate::auth::session_repository::{nullable_text, profile_date, row_number, row_text};
    let theme_raw = row_text(row, "THEME_MODE");
    let font_raw = row_text(row, "FONT_SIZE");
    let motion_raw = row_text(row, "MOTION_FEEL");
    let glass_raw = row_text(row, "GLASS_INTENSITY");
    let compact = match row.get("COMPACT_MODE") {
        Some(DbValue::I64(v)) => *v == 1,
        Some(DbValue::F64(v)) => *v == 1.0,
        Some(DbValue::String(s)) => s.trim() == "1",
        _ => false,
    };
    serde_json::json!({
        "user_id": row_number(row, "USER_ID"),
        "theme_mode": normalize_enum(&theme_raw, "system", &["light", "dark", "system"]),
        "font_size": normalize_enum(&font_raw, "normal", &["small", "normal", "large"]),
        "compact_mode": compact,
        "motion_feel": normalize_enum(&motion_raw, "silky", &["crisp", "silky", "springy"]),
        "glass_intensity": normalize_enum(&glass_raw, "standard", &["standard", "subtle"]),
        "updated_at": nullable_text(row, "UPDATED_AT").map(|s| profile_date(&s)).unwrap_or_default()
    })
}

fn run(
    connection: &oracle::Connection,
    user: i64,
    patch: Option<&UiPreferencesPatch>,
) -> Result<UiPreferencesRead, ()> {
    if user <= 0 {
        return Err(());
    }
    let snapshot = readiness::collect_ui_preferences_snapshot(connection).map_err(|_| ())?;
    if readiness::validate_feature_snapshot(&snapshot, "ui-preferences").is_err() {
        return Ok(UiPreferencesRead::SchemaUnavailable);
    }
    let tx = OracleTx::new(connection);
    let outcome = (|| -> Result<UiPreferencesRead, ()> {
        let values = bind_values(BindMap::from([("user_id".into(), DbValue::I64(user))]));
        let refs = bind_refs(&values);
        let locked = match connection.query_row_as_named::<i64>(
            "SELECT user_id FROM n_users WHERE user_id=:user_id FOR UPDATE",
            &refs,
        ) {
            Ok(id) => id,
            Err(error) if error.kind() == oracle::ErrorKind::NoDataFound => {
                return Ok(UiPreferencesRead::UserMissing)
            }
            Err(_) => return Err(()),
        };
        if locked != user {
            return Err(());
        }
        tx.execute(
            "MERGE INTO n_user_ui_preferences p USING (SELECT :user_id AS user_id FROM dual) src ON (p.user_id = src.user_id) WHEN NOT MATCHED THEN INSERT (user_id) VALUES (src.user_id)",
            BindMap::from([("user_id".into(), DbValue::I64(user))]),
        )
        .map_err(|_| ())?;
        if let Some(patch) = patch {
            if let Some((sql, binds)) = update_statement(user, patch) {
                tx.execute(&sql, binds).map_err(|_| ())?;
            }
        }
        let mut rows = connection
            .query_named(
                "SELECT user_id,theme_mode,font_size,compact_mode,motion_feel,glass_intensity,updated_at FROM n_user_ui_preferences WHERE user_id=:user_id",
                &refs,
            )
            .map_err(|_| ())?;
        let Some(row) = rows.next() else {
            return Ok(UiPreferencesRead::Missing);
        };
        let row = oracle_row_to_db_row(&row.map_err(|_| ())?).map_err(|_| ())?;
        if rows.next().is_some()
            || crate::auth::session_repository::row_number(&row, "USER_ID") != user
        {
            return Err(());
        }
        Ok(UiPreferencesRead::Ready(map_row(&row)))
    })();
    match outcome {
        Ok(UiPreferencesRead::Ready(value)) => {
            if tx.commit().is_err() {
                let _ = tx.rollback();
                return Err(());
            }
            Ok(UiPreferencesRead::Ready(value))
        }
        Ok(other) => {
            tx.rollback().map_err(|_| ())?;
            Ok(other)
        }
        Err(()) => {
            let _ = tx.rollback();
            Err(())
        }
    }
}

pub(crate) fn execute(
    connection: &oracle::Connection,
    user: u64,
) -> Result<UiPreferencesRead, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    run(connection, user, None).map_err(|_| DbError::SchemaNotReady)
}

pub(crate) fn execute_patch(
    connection: &oracle::Connection,
    user: u64,
    patch: &UiPreferencesPatch,
) -> Result<UiPreferencesRead, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    run(connection, user, Some(patch)).map_err(|_| DbError::SchemaNotReady)
}

fn to_response(result: UiPreferencesRead) -> Result<axum::response::Response, ApiError> {
    let value = match result {
        UiPreferencesRead::Ready(value) => value,
        UiPreferencesRead::UserMissing => return Err(ApiError::not_found("用户不存在")),
        UiPreferencesRead::Missing => return Err(ApiError::not_found("界面偏好不存在")),
        UiPreferencesRead::SchemaUnavailable => {
            return Err(ApiError::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "服务暂不可用，请稍后重试。",
            ))
        }
    };
    let mut response = axum::Json(V2Response::ok(value)).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

pub(crate) async fn get(
    axum::extract::State(state): axum::extract::State<crate::auth::sessions::NativeState>,
    headers: axum::http::HeaderMap,
) -> Result<axum::response::Response, ApiError> {
    let user = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
    let result = state
        .repository
        .get_ui_preferences(user)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    to_response(result)
}

pub(crate) async fn patch(
    axum::extract::State(state): axum::extract::State<crate::auth::sessions::NativeState>,
    request: axum::http::Request<axum::body::Body>,
) -> Result<axum::response::Response, ApiError> {
    let (parts, body) = request.into_parts();
    let user = crate::posts::bookmark::interaction_actor(&state, &parts.headers).await?;
    let bytes = axum::body::to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let input = crate::auth::login::request_body(&parts.headers, &bytes)?;
    let patch = parse(&input)?;
    let result = state
        .repository
        .patch_ui_preferences(user, &patch)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    to_response(result)
}
