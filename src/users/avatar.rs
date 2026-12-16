// 用户头像上传与原子替换模块：负责解析 multipart 头像上传请求、按文件魔数校验图片格式、
// 发布对象到存储层，并在单一 Oracle 事务内写入媒体资产记录及更新用户头像引用。
// 限制参数与 SQL 语句来自编译期契约 `contracts/requirements/user-avatar.json`。

use crate::{
    auth::sessions::NativeState,
    db::{oracle::BindMap, tx::OracleTx, value::DbValue},
    httpx::{errors::ApiError, response::V2Response},
    media::{
        publish,
        multipart::{self, Limits, ParseError},
        upload_transaction::MediaUploadOutcome,
    },
    posts::bookmark::interaction_actor,
    storage::local_http::LocalStorageConfig,
};
use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, Request, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use chrono::{Datelike, Utc};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, sync::OnceLock};
use tokio::io::AsyncReadExt;

/// 允许的头像图片格式定义，通过文件头魔数（十六进制前缀）识别真实类型。
#[derive(Deserialize)]
struct Format {
    hex: String,
    mime: String,
    extension: String,
}

/// 头像上传契约配置，包含 multipart 限额、允许格式白名单及数据库 SQL 映射。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    max_file_bytes: u64,
    max_field_bytes: u64,
    max_files: usize,
    max_fields: usize,
    formats: Vec<Format>,
    sql: HashMap<String, String>,
}

/// 惰性加载并缓存头像上传契约单例。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/user-avatar.json"
        ))
        .expect("valid avatar contract")
    })
}

/// 待写入数据库的头像上传元数据。
pub struct AvatarUpload {
    pub user_id: i64,
    pub size: i64,
    pub name: String,
    pub key: String,
    pub url: String,
    pub mime: String,
}

/// 在单个 Oracle 事务内锁定活跃用户、写入 `n_media_assets` 并更新 `n_users` 头像指针。
///
/// 返回 `MediaUploadOutcome` 供上层 `publish::finalize` 决定保留对象还是回收孤儿文件：
/// - 预处理阶段失败且回滚成功时 `cleanup_safe = true`，可安全删除已上传对象；
/// - `commit` 失败时落库结果不确定，故 `cleanup_safe = false` 以防误删已生效头像。
pub(crate) fn replace(
    connection: &oracle::Connection,
    input: AvatarUpload,
) -> MediaUploadOutcome<i64> {
    let sql = &contract().sql;
    let tx = OracleTx::new(connection);
    let prepare = || -> Result<i64, ()> {
        // 先行锁活跃用户记录，串行化同一用户的并发头像替换并确认账号未被停用
        let locked = connection
            .query_row_as_named::<i64>(&sql["lock"], &[("user_id", &input.user_id)])
            .map_err(|_| ())?;
        if locked != input.user_id {
            return Err(());
        }
        // 从序列获取媒体 ID，并确保处于 JS Number 安全整数范围（1..=2^53-1）内
        let id = connection
            .query_row_as::<i64>(&sql["next"], &[])
            .map_err(|_| ())?;
        if !(1..=9_007_199_254_740_991).contains(&id) {
            return Err(());
        }
        let reference = BindMap::from([
            ("user_id".into(), DbValue::I64(input.user_id)),
            ("media_id".into(), DbValue::I64(id)),
            ("public_url".into(), DbValue::String(input.url)),
        ]);
        let mut media = reference.clone();
        media.extend([
            ("file_name".into(), DbValue::String(input.name)),
            ("storage_key".into(), DbValue::String(input.key)),
            ("file_size".into(), DbValue::I64(input.size)),
            ("mime_type".into(), DbValue::String(input.mime)),
        ]);
        // 媒体资产插入与用户头像字段更新必须恰好各影响 1 行，否则回滚
        if tx
            .execute(&sql["insert"], media)
            .map_err(|_| ())?
            .rows_affected
            != 1
            || tx
                .execute(&sql["update"], reference)
                .map_err(|_| ())?
                .rows_affected
                != 1
        {
            return Err(());
        }
        Ok(id)
    };
    match prepare() {
        Ok(id) if tx.commit().is_ok() => MediaUploadOutcome::Created(id),
        // 提交阶段出错无法确定数据库是否已生效，标记为不可安全清理远端/本地对象
        Ok(_) => MediaUploadOutcome::Failed {
            cleanup_safe: false,
            schema_unavailable: false,
        },
        Err(()) => MediaUploadOutcome::Failed {
            cleanup_safe: tx.rollback().is_ok(),
            schema_unavailable: false,
        },
    }
}

/// 头像上传 HTTP 入口包装：无论成功或失败均附加 `Cache-Control: private, no-store`。
pub(crate) async fn upload(
    State(state): State<NativeState>,
    config: Option<Extension<LocalStorageConfig>>,
    request: Request<Body>,
) -> Response {
    let mut response = upload_inner(state, config.map(|value| value.0), request)
        .await
        .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 头像上传核心流程：鉴权 -> 校验 multipart 与存储可用性 -> 魔数验图 -> 生成安全键名 ->
/// 先发布对象再提交数据库替换事务，最后由 `publish::finalize` 统一处理提交或清理。
async fn upload_inner(
    state: NativeState,
    config: Option<LocalStorageConfig>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let actor = interaction_actor(&state, &parts.headers).await?;
    let server_error = || ApiError::server_error("服务器内部错误");
    // 校验 Content-Type 主类型（忽略 charset/boundary 等参数）必须为 multipart/form-data
    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .unwrap_or("");
    if !content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim_end()
        .eq_ignore_ascii_case("multipart/form-data")
    {
        return Err(ApiError::bad_request("请使用 multipart/form-data 上传头像"));
    }
    // 未注入存储配置时回退默认配置；若当前环境不支持本地媒体存储则返回 50301
    let config = config.unwrap_or_else(|| LocalStorageConfig::from_lookup(|_| None));
    if config.unsupported {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "媒体存储暂不可用",
        ));
    }
    let boundary =
        multer::parse_boundary(content_type).map_err(|_| ApiError::bad_request("头像上传失败"))?;
    let contract = contract();
    // 按契约限制解析上传流，同时支持标准字段名及别名 "avatar"
    let mut media = multipart::parse_with_alias(
        body,
        &boundary,
        Limits {
            file_bytes: contract.max_file_bytes,
            total_file_bytes: contract.max_file_bytes,
            field_bytes: contract.max_field_bytes,
            files: contract.max_files,
            fields: contract.max_fields,
        },
        "avatar",
    )
    .await
    .map_err(|error| match error {
        ParseError::NoFile => ApiError::bad_request("上传文件为空"),
        ParseError::Invalid | ParseError::InvalidAccessScope => ApiError::bad_request("头像上传失败"),
        ParseError::Storage => server_error(),
    })?;
    // 仅读取临时文件前 8 字节并比对十六进制魔数，防客户端伪造 MIME 或扩展名
    let mut prefix = Vec::with_capacity(8);
    (&mut media.file)
        .take(8)
        .read_to_end(&mut prefix)
        .await
        .map_err(|_| server_error())?;
    let signature = hex::encode(prefix);
    let format = contract
        .formats
        .iter()
        .find(|format| signature.starts_with(&format.hex))
        .ok_or_else(|| ApiError::bad_request("头像仅支持 jpg、png、gif 图片"))?;

    // 清洗原始文件名：为空、超长、含路径分隔符或 ASCII 控制字符时回退为默认文件名
    let name = if media.name.is_empty()
        || media.name.len() > 255
        || media.name.contains(['/', '\\'])
        || media.name.chars().any(|ch| ch < ' ' || ch == '\u{7f}')
    {
        format!("avatar{}", format.extension)
    } else {
        media.name
    };
    // 生成按用户 ID 与 UTC 年/月分桶的随机存储键，避免路径遍历与重名覆盖
    let now = Utc::now();
    let key = format!(
        "avatars/{actor}/{:04}/{:02}/{}{}",
        now.year(),
        now.month(),
        uuid::Uuid::new_v4(),
        format.extension
    );
    let url = state
        .storage_urls
        .normalize_avatar(&format!("/storage/{key}"))
        .map_err(|_| server_error())?;
    let input = AvatarUpload {
        user_id: i64::try_from(actor).map_err(|_| server_error())?,
        size: media.size as i64,
        name,
        key: key.clone(),
        url: url.clone(),
        mime: format.mime.clone(),
    };
    // 两阶段发布：先将文件写入对象存储，再执行数据库替换，由 finalize 根据事务结果决定提交或回滚清理
    let object = publish::publish(config,media.file,media.size,key,&input.mime)
        .await.map_err(|_| server_error())?;
    let result = state.repository.replace_user_avatar(input).await;
    let id = publish::finalize(object,result).await
        .map_err(|_| server_error())?;
    Ok(Json(V2Response::ok(
        json!({ "avatar_url": url, "avatar_media_id": id }),
    ))
    .into_response())
}
