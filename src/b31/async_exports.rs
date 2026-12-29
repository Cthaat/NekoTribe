#[cfg(test)]
use std::collections::HashMap;
use std::io::{Cursor, Write};

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
#[cfg(test)]
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
#[cfg(test)]
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use crate::{
    auth::sessions::NativeState,
    b31::oracle_store::{B31OracleOp, B31OracleOutcome},
    users::account_resources::AccountExport,
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};

pub const EXPORT_TTL_SECONDS: i64 = 86400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportStatus {
    Pending,
    Running,
    Ready,
    Failed,
    Expired,
}

impl ExportStatus {
    pub(crate) fn from_db(status: &str) -> Result<Self, ApiError> {
        match status {
            "pending" => Ok(Self::Pending),
            "running" => Ok(Self::Running),
            "ready" => Ok(Self::Ready),
            "failed" => Ok(Self::Failed),
            "expired" => Ok(Self::Expired),
            _ => Err(export_unavailable()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportJobSummary {
    pub id: String,
    pub user_id: u64,
    pub format: String,
    pub status: ExportStatus,
    pub created_at: String,
    pub expires_at: String,
    pub artifact_bytes: Option<usize>,
    pub error_code: Option<String>,
    pub failed_at: Option<String>,
}

#[cfg(test)]
#[derive(Debug, Clone)]
struct StoredExportJob {
    summary: ExportJobSummary,
    expires_at_dt: DateTime<Utc>,
    payload: Option<Vec<u8>>,
    content_type: &'static str,
}

#[derive(Debug, Deserialize)]
pub struct CreateExportInput {
    pub format: String,
}

#[cfg(test)]
#[derive(Default)]
pub struct ExportStore {
    jobs: HashMap<String, StoredExportJob>,
}

pub(crate) fn export_unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "导出服务暂不可用")
}

pub(crate) fn build_payload(
    user_id: u64,
    format: &str,
    created_at: &str,
    snapshot: &AccountExport,
) -> Result<(&'static str, Vec<u8>), ApiError> {
    let posts = snapshot.posts.len();
    let bookmarks = snapshot.bookmarks.len();
    let manifest = json!({
        "userId": user_id, "format": format, "exportedAt": created_at,
        "version": "b31-export-v1", "postsCount": posts, "bookmarksCount": bookmarks
    });
    let profile = json!({ "userId": user_id });
    let encode = |value: &serde_json::Value| {
        serde_json::to_vec_pretty(value).map_err(|_| export_unavailable())
    };
    match format {
        "json" => Ok((
            "application/json; charset=utf-8",
            encode(&json!({
                "manifest": manifest, "profile": profile,
                "posts": snapshot.posts, "bookmarks": snapshot.bookmarks
            }))?,
        )),
        "markdown" => Ok((
            "text/markdown; charset=utf-8",
            format!(
                "# NekoTribe Export\n\n- User ID: {user_id}\n- Exported At: {created_at}\n- Posts: {posts}\n- Bookmarks: {bookmarks}\n\n{}",
                snapshot.markdown_body()
            ).into_bytes(),
        )),
        "zip" => {
            let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
            for (name, value) in [
                ("manifest.json", manifest),
                ("profile.json", profile),
                ("posts.json", json!(snapshot.posts)),
                ("bookmarks.json", json!(snapshot.bookmarks)),
            ] {
                archive.start_file(name, SimpleFileOptions::default())
                    .map_err(|_| export_unavailable())?;
                archive.write_all(&encode(&value)?).map_err(|_| export_unavailable())?;
            }
            let bytes = archive.finish().map_err(|_| export_unavailable())?.into_inner();
            Ok(("application/zip", bytes))
        }
        _ => Err(ApiError::unprocessable("导出格式仅支持 json、markdown 或 zip")),
    }
}

#[cfg(test)]
impl ExportStore {
    fn expire_if_needed(job: &mut StoredExportJob, now: DateTime<Utc>) {
        if now >= job.expires_at_dt || job.summary.status == ExportStatus::Expired {
            job.summary.status = ExportStatus::Expired;
            job.summary.artifact_bytes = None;
            job.summary.error_code = None;
            job.summary.failed_at = None;
            job.payload = None;
        }
    }

    fn create_job(
        &mut self,
        user_id: u64,
        format: &str,
        defer_ready: bool,
        now: DateTime<Utc>,
    ) -> Result<ExportJobSummary, ApiError> {
        if !matches!(format, "json" | "markdown" | "zip") {
            return Err(ApiError::unprocessable(
                "导出格式仅支持 json、markdown 或 zip",
            ));
        }
        for existing in self.jobs.values_mut() {
            if existing.summary.user_id != user_id {
                continue;
            }
            Self::expire_if_needed(existing, now);
            if matches!(existing.summary.status, ExportStatus::Pending | ExportStatus::Running) {
                return Err(ApiError::conflict("已有进行中的导出任务"));
            }
        }
        let created_at = now.to_rfc3339();
        let exp = now + Duration::seconds(EXPORT_TTL_SECONDS);
        let id = Uuid::new_v4().simple().to_string();
        let (status, payload, content_type, bytes) = if defer_ready {
            (ExportStatus::Pending, None, "application/octet-stream", None)
        } else {
            let (ct, bytes_vec) = build_payload(user_id, format, &created_at, &AccountExport::from_rows(&[], &[]))?;
            let len = bytes_vec.len();
            (ExportStatus::Ready, Some(bytes_vec), ct, Some(len))
        };
        let job = StoredExportJob {
            summary: ExportJobSummary {
                id: id.clone(),
                user_id,
                format: format.into(),
                status,
                created_at,
                expires_at: exp.to_rfc3339(),
                artifact_bytes: bytes,
                error_code: None,
                failed_at: None,
            },
            expires_at_dt: exp,
            payload,
            content_type,
        };
        let out = job.summary.clone();
        self.jobs.insert(id, job);
        Ok(out)
    }

    pub fn get_status(
        &mut self,
        user_id: u64,
        id: &str,
        now: DateTime<Utc>,
    ) -> Result<ExportJobSummary, ApiError> {
        let job = self
            .jobs
            .get_mut(id)
            .filter(|j| j.summary.user_id == user_id)
            .ok_or_else(|| ApiError::not_found("导出任务不存在"))?;
        Self::expire_if_needed(job, now);
        Ok(job.summary.clone())
    }

    pub fn download(
        &mut self,
        user_id: u64,
        id: &str,
        now: DateTime<Utc>,
    ) -> Result<(&'static str, Vec<u8>), ApiError> {
        let job = self
            .jobs
            .get_mut(id)
            .filter(|j| j.summary.user_id == user_id)
            .ok_or_else(|| ApiError::not_found("导出任务不存在"))?;
        Self::expire_if_needed(job, now);
        if job.summary.status == ExportStatus::Expired {
            return Err(ApiError::new(
                StatusCode::GONE,
                41001,
                "导出链接已过期并清理",
            ));
        }
        if job.summary.status != ExportStatus::Ready {
            return Err(ApiError::conflict("导出任务尚未就绪"));
        }
        Ok((job.content_type, job.payload.clone().unwrap_or_default()))
    }
}

pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/account/exports", post(create_ep))
        .route("/api/v2/account/exports/{id}", get(status_ep))
        .route("/api/v2/account/exports/{id}/download", get(download_ep))
        .layer(axum::middleware::map_response(private_response))
}

async fn private_response(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

fn json_result(outcome: B31OracleOutcome) -> Result<Json<V2Response<serde_json::Value>>, ApiError> {
    match outcome {
        B31OracleOutcome::Json(result) => Ok(Json(V2Response::ok(result?))),
        _ => Err(export_unavailable()),
    }
}

async fn create_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<CreateExportInput>,
) -> Result<Json<V2Response<serde_json::Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if !matches!(input.format.as_str(), "json" | "markdown" | "zip") {
        return Err(ApiError::unprocessable("导出格式仅支持 json、markdown 或 zip"));
    }
    let outcome = state.repository
        .run_b31_oracle(B31OracleOp::CreateExport { user, format: input.format })
        .await.map_err(|_| export_unavailable())?;
    json_result(outcome)
}

async fn status_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<V2Response<serde_json::Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let outcome = state.repository
        .run_b31_oracle(B31OracleOp::GetExport { user, job_id: id })
        .await.map_err(|_| export_unavailable())?;
    json_result(outcome)
}

async fn download_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let outcome = state.repository
        .run_b31_oracle(B31OracleOp::DownloadExport { user, job_id: id })
        .await.map_err(|_| export_unavailable())?;
    let B31OracleOutcome::Binary(result) = outcome else {
        return Err(export_unavailable());
    };
    let (ct, bytes) = result?;
    let content_type = HeaderValue::from_str(&ct).map_err(|_| export_unavailable())?;
    Ok(([(header::CONTENT_TYPE, content_type)], bytes).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_store_cannot_report_ready() {
        assert!(matches!(json_result(B31OracleOutcome::Fallback),
            Err(error) if error.status() == StatusCode::SERVICE_UNAVAILABLE));
    }

    #[test]
    fn concurrency_zip_and_24h_ttl_cleanup_match_contract() {
        let mut store = ExportStore::default();
        let base = "2026-12-01T00:00:00Z".parse::<DateTime<Utc>>().unwrap();
        let pending = store.create_job(1, "json", true, base).unwrap();
        assert_eq!(
            store
                .create_job(1, "zip", false, base)
                .unwrap_err()
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            store.download(2, &pending.id, base).unwrap_err().status(),
            StatusCode::NOT_FOUND
        );

        let ready = store.create_job(2, "zip", false, base).unwrap();
        let (ct, payload) = store
            .download(2, &ready.id, base + Duration::seconds(10))
            .unwrap();
        assert_eq!(ct, "application/zip");
        assert_eq!(&payload[..4], b"PK\x03\x04");

        let exp = base + Duration::seconds(EXPORT_TTL_SECONDS);
        assert_eq!(
            store.download(2, &ready.id, exp).unwrap_err().status(),
            StatusCode::GONE
        );
        let st = store.get_status(2, &ready.id, exp).unwrap();
        assert_eq!(st.status, ExportStatus::Expired);
        assert!(st.artifact_bytes.is_none());
    }
}
