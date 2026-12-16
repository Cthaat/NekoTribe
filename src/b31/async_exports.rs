// B3.1 账号数据异步导出模块，提供导出任务创建、状态查询与产物下载接口。
// 进程内通过全局互斥存储管理任务生命周期：单用户并发防冲突、按格式构造导出载荷（JSON/Markdown/ZIP），
// 并在查询/下载前基于 24 小时 TTL 执行惰性过期清理与属主隔离校验（非属主统一返回 404）。

use std::collections::HashMap;
use std::io::{Cursor, Write};
use std::sync::{Arc, Mutex, OnceLock};

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};

/// 导出任务及产物在内存中的有效期（秒），默认 24 小时，超期后触发惰性清理。
pub const EXPORT_TTL_SECONDS: i64 = 86400;

/// 对外返回的导出任务摘要信息，序列化为 camelCase JSON。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportJobSummary {
    /// 导出任务唯一标识（无连字符 UUID）。
    pub id: String,
    /// 任务所属用户 ID。
    pub user_id: u64,
    /// 导出格式，仅允许 `json`、`markdown` 或 `zip`。
    pub format: String,
    /// 当前任务状态：`pending`、`running`、`ready` 或 `expired`。
    pub status: String,
    /// 任务创建时间（RFC3339 格式）。
    pub created_at: String,
    /// 任务及下载链接过期时间（RFC3339 格式）。
    pub expires_at: String,
    /// 就绪态产物的字节大小；未就绪或已过期清理时为 `None`。
    pub artifact_bytes: Option<usize>,
}

/// 进程内持久化的完整导出任务记录，包含摘要及内部产物数据。
#[derive(Debug, Clone)]
struct StoredExportJob {
    summary: ExportJobSummary,
    /// 用于高效时间比较的过期时间戳，与 `summary.expires_at` 保持一致。
    expires_at_dt: DateTime<Utc>,
    /// 已生成的导出文件字节载荷；未就绪或过期清理后释放为 `None`。
    payload: Option<Vec<u8>>,
    /// 下载响应使用的静态 `Content-Type` 头值。
    content_type: &'static str,
}

/// 创建导出任务的 HTTP 请求体。
#[derive(Debug, Deserialize)]
pub struct CreateExportInput {
    /// 目标导出格式（`json` / `markdown` / `zip`）。
    pub format: String,
}

/// 进程内导出任务仓库，以任务 ID 为键保存所有用户的导出任务。
#[derive(Default)]
pub struct ExportStore {
    jobs: HashMap<String, StoredExportJob>,
}

/// 获取全局单例导出任务存储的共享互斥句柄，供所有 HTTP 端点并发访问。
fn shared_store() -> &'static Arc<Mutex<ExportStore>> {
    static STORE: OnceLock<Arc<Mutex<ExportStore>>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(Mutex::new(ExportStore::default())))
}

/// 根据目标格式构造导出载荷并返回 `(Content-Type, 产物字节)`。
fn build_payload(user_id: u64, format: &str, created_at: &str) -> (&'static str, Vec<u8>) {
    // 构造基础清单与用户档案快照，作为各类导出格式的公共数据源。
    let manifest = json!({
        "userId": user_id,
        "format": format,
        "exportedAt": created_at,
        "version": "b31-export-v1"
    });
    let profile = json!({ "userId": user_id });
    match format {
        "json" => (
            "application/json; charset=utf-8",
            serde_json::to_vec_pretty(&json!({
                "manifest": manifest,
                "profile": profile,
                "posts": []
            }))
            .unwrap_or_default(),
        ),
        "markdown" => (
            "text/markdown; charset=utf-8",
            format!("# NekoTribe Export\n\n- User ID: {user_id}\n- Exported At: {created_at}\n")
                .into_bytes(),
        ),
        // 默认及 `zip` 分支：在内存中打包 manifest/profile/posts 三个 JSON 文件为标准 ZIP 归档。
        _ => {
            let mut cursor = Cursor::new(Vec::new());
            // 限定 ZipWriter 生命周期，确保 finish() 写入中央目录并释放对 cursor 的可变借用。
            {
                let mut zw = ZipWriter::new(&mut cursor);
                let opts = SimpleFileOptions::default();
                let _ = zw.start_file("manifest.json", opts);
                let _ = zw.write_all(&serde_json::to_vec_pretty(&manifest).unwrap_or_default());
                let _ = zw.start_file("profile.json", opts);
                let _ = zw.write_all(&serde_json::to_vec_pretty(&profile).unwrap_or_default());
                let _ = zw.start_file("posts.json", opts);
                let _ = zw.write_all(b"[]\n");
                let _ = zw.finish();
            }
            ("application/zip", cursor.into_inner())
        }
    }
}

impl ExportStore {
    /// 惰性过期检查与内存清理：若任务已到期或已处于 `expired` 状态，则清空二进制载荷及大小元数据。
    fn expire_if_needed(job: &mut StoredExportJob, now: DateTime<Utc>) {
        if now >= job.expires_at_dt || job.summary.status == "expired" {
            job.summary.status = "expired".into();
            job.summary.artifact_bytes = None;
            job.payload = None;
        }
    }

    /// 为指定用户创建导出任务。
    ///
    /// - `defer_ready` 为 `true` 时创建为 `pending` 待处理态（常用于测试并发冲突场景）；
    /// - `defer_ready` 为 `false` 时立即同步生成产物并置为 `ready`。
    /// - 若格式不受支持返回 422；若该用户已有未过期的进行中任务返回 409。
    pub fn create_job(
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
        // 扫描当前用户的历史任务：先执行惰性过期避免已超时任务误拦截，再校验是否存在进行中任务。
        for existing in self.jobs.values_mut() {
            if existing.summary.user_id != user_id {
                continue;
            }
            Self::expire_if_needed(existing, now);
            if matches!(existing.summary.status.as_str(), "pending" | "running") {
                return Err(ApiError::conflict("已有进行中的导出任务"));
            }
        }
        let created_at = now.to_rfc3339();
        let exp = now + Duration::seconds(EXPORT_TTL_SECONDS);
        let id = Uuid::new_v4().simple().to_string();
        // 根据是否延迟就绪决定立即生成导出载荷或保持空载荷等待状态。
        let (status, payload, content_type, bytes) = if defer_ready {
            ("pending", None, "application/octet-stream", None)
        } else {
            let (ct, bytes_vec) = build_payload(user_id, format, &created_at);
            let len = bytes_vec.len();
            ("ready", Some(bytes_vec), ct, Some(len))
        };
        let job = StoredExportJob {
            summary: ExportJobSummary {
                id: id.clone(),
                user_id,
                format: format.into(),
                status: status.into(),
                created_at,
                expires_at: exp.to_rfc3339(),
                artifact_bytes: bytes,
            },
            expires_at_dt: exp,
            payload,
            content_type,
        };
        let out = job.summary.clone();
        self.jobs.insert(id, job);
        Ok(out)
    }

    /// 查询指定导出任务的最新状态；仅任务属主可访问（他人访问统一伪装为 404），查询前刷新过期状态。
    pub fn get_status(
        &mut self,
        user_id: u64,
        id: &str,
        now: DateTime<Utc>,
    ) -> Result<ExportJobSummary, ApiError> {
        // 先按属主过滤再转 404，防止跨用户探测任务 ID 是否存在。
        let job = self
            .jobs
            .get_mut(id)
            .filter(|j| j.summary.user_id == user_id)
            .ok_or_else(|| ApiError::not_found("导出任务不存在"))?;
        Self::expire_if_needed(job, now);
        Ok(job.summary.clone())
    }

    /// 下载已就绪的导出产物，返回 `(Content-Type, 文件字节)`。
    ///
    /// - 任务不存在或非当前用户所有：返回 404；
    /// - 任务已过 24 小时 TTL：返回 410 Gone（业务码 41001）；
    /// - 任务仍处于未就绪状态（如 `pending`/`running`）：返回 409 Conflict。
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
        // 下载前先触发惰性过期清理，确保超期链接不会下发残留数据。
        Self::expire_if_needed(job, now);
        if job.summary.status == "expired" {
            return Err(ApiError::new(
                StatusCode::GONE,
                41001,
                "导出链接已过期并清理",
            ));
        }
        if job.summary.status != "ready" {
            return Err(ApiError::conflict("导出任务尚未就绪"));
        }
        Ok((job.content_type, job.payload.clone().unwrap_or_default()))
    }
}

/// 构建账号异步导出相关的 Axum 子路由。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/account/exports", post(create_ep))
        .route("/api/v2/account/exports/{id}", get(status_ep))
        .route("/api/v2/account/exports/{id}/download", get(download_ep))
}

/// `POST /api/v2/account/exports`：校验登录态后立即生成导出任务并返回任务摘要。
async fn create_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<CreateExportInput>,
) -> Result<Json<V2Response<ExportJobSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    // HTTP 接口默认 `defer_ready = false`，立即产出可下载产物。
    Ok(Json(V2Response::ok(g.create_job(
        user,
        &input.format,
        false,
        Utc::now(),
    )?)))
}

/// `GET /api/v2/account/exports/{id}`：校验登录态并查询指定导出任务的当前状态。
async fn status_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<V2Response<ExportJobSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.get_status(user, &id, Utc::now())?)))
}

/// `GET /api/v2/account/exports/{id}/download`：下载导出产物并附带对应的 `Content-Type` 响应头。
async fn download_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    let (ct, bytes) = g.download(user, &id, Utc::now())?;
    let mut resp = (StatusCode::OK, bytes).into_response();
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 验证并发导出冲突（409）、跨用户属主隔离（404）、ZIP 魔数校验以及 24 小时 TTL 过期清理（410）契约。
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
        assert_eq!(st.status, "expired");
        assert!(st.artifact_bytes.is_none());
    }
}
