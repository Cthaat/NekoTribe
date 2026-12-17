use crate::{
    auth::{
        login::{js_trim, scalar},
        readiness,
        session_list::{session_pagination, SessionPage},
        session_repository::{row_number, row_text},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{OriginalUri, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct ParsedFeedback {
    pub category: String,
    pub subject: String,
    pub message: String,
    pub page_path: Option<String>,
    pub client_platform: String,
}

#[derive(Debug)]
pub enum FeedbackWriteOutcome {
    Created(Value),
    MissingUser,
    SchemaUnavailable,
}

#[derive(Debug)]
pub enum FeedbackListOutcome {
    Found(Value, u64),
    SchemaUnavailable,
}

pub fn parse(body: &Value) -> Result<ParsedFeedback, ApiError> {
    let obj = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体必须是 JSON 对象"))?;

    let category = match obj.get("category") {
        None | Some(Value::Null) => "other".to_owned(),
        Some(v) => js_trim(&scalar(Some(v))).to_ascii_lowercase(),
    };
    if !matches!(category.as_str(), "bug" | "feature" | "ux" | "other") {
        return Err(ApiError::bad_request(
            "category 仅支持 bug、feature、ux 或 other",
        ));
    }

    let raw_subject = obj
        .get("subject")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("subject 长度须为 1-120 字符"))?;
    let subject: String = raw_subject
        .chars()
        .map(|c| match c {
            '\r' | '\n' | '\t' => ' ',
            other => other,
        })
        .collect::<String>()
        .trim()
        .to_owned();
    let subject_len = subject.chars().count();
    if !(1..=120).contains(&subject_len) {
        return Err(ApiError::bad_request("subject 长度须为 1-120 字符"));
    }

    let raw_message = obj
        .get("message")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("message 长度须为 5-2000 字符"))?;
    let message = raw_message.trim().to_owned();
    let message_len = message.chars().count();
    if !(5..=2000).contains(&message_len) {
        return Err(ApiError::bad_request("message 长度须为 5-2000 字符"));
    }

    let page_path = match obj.get("page_path") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let cleaned: String = s
                .chars()
                .filter(|c| !c.is_control())
                .collect::<String>()
                .trim()
                .to_owned();
            if cleaned.len() > 255 {
                return Err(ApiError::bad_request("page_path 长度不能超过 255 字符"));
            }
            if cleaned.is_empty() {
                None
            } else {
                Some(cleaned)
            }
        }
        Some(_) => return Err(ApiError::bad_request("page_path 必须为字符串")),
    };

    let client_platform = match obj.get("client_platform") {
        None | Some(Value::Null) => "web".to_owned(),
        Some(v) => js_trim(&scalar(Some(v))).to_ascii_lowercase(),
    };
    if !matches!(client_platform.as_str(), "web" | "flutter" | "api") {
        return Err(ApiError::bad_request(
            "client_platform 仅支持 web、flutter 或 api",
        ));
    }

    Ok(ParsedFeedback {
        category,
        subject,
        message,
        page_path,
        client_platform,
    })
}

fn map_row(row: &DbRow) -> Value {
    let raw_page = row_text(row, "PAGE_PATH");
    let page_val = if raw_page.is_empty() {
        Value::Null
    } else {
        Value::String(raw_page)
    };
    let created = match row.get("CREATED_AT") {
        Some(DbValue::TimestampString(value)) => Value::String(value.clone()),
        Some(DbValue::String(value)) => Value::String(value.clone()),
        _ => Value::String(String::new()),
    };
    json!({
        "feedback_id": row_number(row, "FEEDBACK_ID"),
        "user_id": row_number(row, "USER_ID"),
        "category": row_text(row, "CATEGORY"),
        "subject": row_text(row, "SUBJECT"),
        "message": row_text(row, "MESSAGE"),
        "page_path": page_val,
        "client_platform": row_text(row, "CLIENT_PLATFORM"),
        "status": row_text(row, "STATUS"),
        "created_at": created,
    })
}

pub(crate) fn execute_create(
    connection: &oracle::Connection,
    user: u64,
    input: &ParsedFeedback,
) -> Result<FeedbackWriteOutcome, DbError> {
    let snapshot = readiness::collect_user_feedback_snapshot(connection)?;
    if readiness::validate_feature_snapshot(&snapshot, "user-feedback").is_err() {
        return Ok(FeedbackWriteOutcome::SchemaUnavailable);
    }
    let user_i64 = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(connection);

    let outcome: Result<FeedbackWriteOutcome, ()> = (|| {
        let urows = query(
            connection,
            "SELECT user_id FROM n_users WHERE user_id = :user_id AND is_active = 1",
            BindMap::from([("user_id".into(), DbValue::I64(user_i64))]),
        )
        .map_err(|_| ())?;
        if urows.is_empty() {
            return Ok(FeedbackWriteOutcome::MissingUser);
        }

        let seq_rows = query(
            connection,
            "SELECT seq_user_feedback.NEXTVAL AS id FROM dual",
            BindMap::new(),
        )
        .map_err(|_| ())?;
        let Some(seq_row) = seq_rows.first() else {
            return Err(());
        };
        let feedback_id = row_number(seq_row, "ID");
        if feedback_id <= 0 {
            return Err(());
        }

        let mut ins = BindMap::new();
        ins.insert("feedback_id".into(), DbValue::I64(feedback_id));
        ins.insert("user_id".into(), DbValue::I64(user_i64));
        ins.insert("category".into(), DbValue::String(input.category.clone()));
        ins.insert("subject".into(), DbValue::String(input.subject.clone()));
        ins.insert("message".into(), DbValue::String(input.message.clone()));
        ins.insert(
            "page_path".into(),
            match &input.page_path {
                Some(p) => DbValue::String(p.clone()),
                None => DbValue::Null,
            },
        );
        ins.insert(
            "client_platform".into(),
            DbValue::String(input.client_platform.clone()),
        );
        tx.execute(
            "INSERT INTO n_user_feedback (feedback_id, user_id, category, subject, message, page_path, client_platform, status) VALUES (:feedback_id, :user_id, :category, :subject, :message, :page_path, :client_platform, 'open')",
            ins,
        )
        .map_err(|_| ())?;

        let rows = query(
            connection,
            "SELECT feedback_id, user_id, category, subject, message, page_path, client_platform, status, created_at FROM n_user_feedback WHERE feedback_id = :feedback_id AND user_id = :user_id",
            BindMap::from([
                ("feedback_id".into(), DbValue::I64(feedback_id)),
                ("user_id".into(), DbValue::I64(user_i64)),
            ]),
        )
        .map_err(|_| ())?;
        let Some(row) = rows.first() else {
            return Err(());
        };
        Ok(FeedbackWriteOutcome::Created(map_row(row)))
    })();

    match outcome {
        Ok(FeedbackWriteOutcome::Created(value)) => {
            if tx.commit().is_err() {
                let _ = tx.rollback();
                return Err(DbError::SchemaNotReady);
            }
            Ok(FeedbackWriteOutcome::Created(value))
        }
        Ok(other) => {
            let _ = tx.rollback();
            Ok(other)
        }
        Err(()) => {
            let _ = tx.rollback();
            Err(DbError::SchemaNotReady)
        }
    }
}

pub(crate) fn execute_list(
    connection: &oracle::Connection,
    user: u64,
    page: SessionPage,
) -> Result<FeedbackListOutcome, DbError> {
    let snapshot = readiness::collect_user_feedback_snapshot(connection)?;
    if readiness::validate_feature_snapshot(&snapshot, "user-feedback").is_err() {
        return Ok(FeedbackListOutcome::SchemaUnavailable);
    }
    let user_i64 = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;

    let crows = query(
        connection,
        "SELECT COUNT(*) AS total FROM n_user_feedback WHERE user_id = :user_id",
        BindMap::from([("user_id".into(), DbValue::I64(user_i64))]),
    )?;
    let total = crows
        .first()
        .map(|row| row_number(row, "TOTAL"))
        .unwrap_or(0);

    let offset = (page.start as i64 - 1).max(0);
    let end_row = page.end as i64;
    let rows = query(
        connection,
        "SELECT feedback_id, user_id, category, subject, message, page_path, client_platform, status, created_at FROM (SELECT f.feedback_id, f.user_id, f.category, f.subject, f.message, f.page_path, f.client_platform, f.status, f.created_at, ROW_NUMBER() OVER (ORDER BY f.created_at DESC, f.feedback_id DESC) AS rn FROM n_user_feedback f WHERE f.user_id = :user_id) WHERE rn > :offset AND rn <= :end_row ORDER BY rn ASC",
        BindMap::from([
            ("user_id".into(), DbValue::I64(user_i64)),
            ("offset".into(), DbValue::I64(offset)),
            ("end_row".into(), DbValue::I64(end_row)),
        ]),
    )?;

    let items: Vec<Value> = rows.iter().map(map_row).collect();
    Ok(FeedbackListOutcome::Found(
        Value::Array(items),
        total.max(0) as u64,
    ))
}

fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "服务暂不可用，请稍后重试。",
    )
}

pub(crate) async fn create(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let result: Result<Json<V2Response<Value>>, ApiError> = async {
        let actor = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let parsed = parse(&body)?;
        let outcome = state
            .repository
            .create_user_feedback(actor, &parsed)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        match outcome {
            FeedbackWriteOutcome::Created(val) => Ok(Json(V2Response::ok(val))),
            FeedbackWriteOutcome::MissingUser => Err(ApiError::not_found("用户不存在")),
            FeedbackWriteOutcome::SchemaUnavailable => Err(unavailable()),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

pub(crate) async fn list_mine(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result: Result<Json<Value>, ApiError> = async {
        let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let page = session_pagination(uri.query().unwrap_or_default());
        let outcome = state
            .repository
            .list_my_user_feedback(viewer, page)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        let (data, total) = match outcome {
            FeedbackListOutcome::Found(data, total) => (data, total),
            FeedbackListOutcome::SchemaUnavailable => return Err(unavailable()),
        };
        let meta = json!({
            "page": page.page,
            "page_size": page.page_size,
            "total": total,
            "has_next": page.end < total as f64
        });
        Ok(Json(json!({"code":200,"message":"success","data":data,"meta":meta})))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
