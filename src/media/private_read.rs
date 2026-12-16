// 私有媒体受控读取模块：提供 `GET/HEAD /api/v2/media/{id}/content` 处理器与底层权限查询。
// 通过只读事务结合 `chat_visibility::Visibility` 核验当前用户对私有附件的访问权限，
// 校验规范化私有存储键后调用 `storage::local_http::read_private` 读取内容（支持 Range），
// 并强制附加 `attachment`、`nosniff` 与 `private, no-store` 安全响应头。
use crate::{
    auth::sessions::{NativeState, SessionStoreError, percent_decode},
    chat_visibility::Visibility,
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::errors::ApiError,
    posts::bookmark::interaction_actor,
    storage::{
        local_http::{LocalStorageConfig, read_private},
        local_policy::normalize_local_key,
    },
};
use axum::{
    Extension,
    extract::{OriginalUri, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::sync::OnceLock;

/// JavaScript 安全正整数上限（`Number.MAX_SAFE_INTEGER`），用于约束用户与媒体 ID 合法范围。
const MAX_SAFE_ID: i64 = 9_007_199_254_740_991;
/// 私有媒体内容受控下载路由模板。
pub(crate) const CONTENT_ROUTE: &str = "/api/v2/media/{id}/content";

/// 私有媒体访问权限查询结果：区分无权/不存在、Schema 未就绪以及允许读取（返回存储键与作用域）。
pub enum Lookup {
    Missing,
    SchemaUnavailable,
    Permitted {
        storage_key: String,
        access_scope: String,
    },
}

/// 经过作用域前缀验证与路径规范化的私有存储键新类型，保证只能指向 `private/chat/` 或 `private/post/`。
pub(crate) struct PrivateKey(String);

impl PrivateKey {
    /// 校验原始键规范化后严格位于给定作用域（`chat`/`post`）对应的私有目录下。
    pub(crate) fn new(raw: &str, scope: &str) -> Option<Self> {
        let prefix = match scope {
            "chat" => "private/chat/",
            "post" => "private/post/",
            _ => return None,
        };
        let key = normalize_local_key(raw).ok()?;
        key.starts_with(prefix).then_some(Self(key))
    }

    /// 返回已验证的规范私有存储键切片。
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

/// 旧版私有媒体权限读取契约（`media-private-read.json`），作为缺少直传扩展附件表时的兼容回退 SQL。
#[derive(Deserialize)]
struct ReadContract {
    query: String,
}

/// 惰性加载并缓存旧版私有媒体权限读取 SQL。
fn query() -> &'static str {
    static CONTRACT: OnceLock<ReadContract> = OnceLock::new();
    &CONTRACT
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../contracts/requirements/media-private-read.json"
            ))
            .expect("valid private media read contract")
        })
        .query
}

/// 在 Oracle 只读事务中判定 `viewer_id` 是否有权读取 `media_id` 对应的私有媒体。
/// 自动协同聊天可见性过滤规则，并在事务结束前强制回滚释放快照；缺列/缺表时映射为 `SchemaUnavailable`。
pub(crate) async fn lookup(
    pool: &OraclePool,
    viewer_id: i64,
    media_id: i64,
) -> Result<Lookup, SessionStoreError> {
    if !(1..=MAX_SAFE_ID).contains(&viewer_id) || !(1..=MAX_SAFE_ID).contains(&media_id) {
        return Ok(Lookup::Missing);
    }
    let result = pool
        .run_blocking(move |connection| {
            connection.execute("SET TRANSACTION READ ONLY", &[])?;
            let tx = OracleTx::new(connection);
            let result: Result<_, DbError> = (|| {
                let visibility = Visibility::load(connection).map_err(|_| DbError::SchemaNotReady)?;
                read_asset(
                    &tx,
                    BindMap::from([
                        ("viewer_id".into(), DbValue::I64(viewer_id)),
                        ("media_id".into(), DbValue::I64(media_id)),
                    ]),
                    |sql, binds| {
                        // 若已启用聊天可见性策略，必须向频道消息连接条件注入 `/* child:m */` 标记，
                        // 使 `Visibility::query` 能精确施加消息可见性谓词。
                        const CHANNEL_ATTACHMENT: &str = "cm.media_id = a.media_id AND m.is_deleted = 0";
                        if visibility.installed() && !sql.contains(CHANNEL_ATTACHMENT) {
                            return Err(DbError::SchemaNotReady);
                        }
                        let sql = sql.replacen(CHANNEL_ATTACHMENT,
                            "cm.media_id = a.media_id AND m.is_deleted = 0/* child:m */", 1);
                        visibility.query(connection, &sql, binds, viewer_id, None)
                    },
                )
            })();
            tx.rollback()?;
            result
        })
        .await;
    match result {
        Ok(Some(row)) => {
            let key = row.get("STORAGE_KEY").and_then(DbValue::as_str);
            let scope = row.get("ACCESS_SCOPE").and_then(DbValue::as_str);
            match (key, scope) {
                (Some(storage_key), Some(access_scope)) => Ok(Lookup::Permitted {
                    storage_key: storage_key.to_owned(),
                    access_scope: access_scope.to_owned(),
                }),
                _ => Ok(Lookup::Missing),
            }
        }
        Ok(None) => Ok(Lookup::Missing),
        Err(error) if matches!(error, DbError::SchemaNotReady) || missing_schema(&error) => Ok(Lookup::SchemaUnavailable),
        Err(_) => Err(SessionStoreError),
    }
}

/// 执行私有媒体权限查询：优先使用包含直传扩展附件表的最新 SQL，仅在确认当前 Schema 尚未创建该附件表时回退旧版契约。
fn read_asset(
    tx: &impl Transaction,
    binds: BindMap,
    read: impl Fn(&str, BindMap) -> Result<Vec<DbRow>, DbError>,
) -> Result<Option<DbRow>, DbError> {
    let sql = &crate::direct_extras::contract().sql.private_media_read;
    let rows = match read(sql, binds.clone()) {
        Err(error) if crate::direct_extras::attachment_table_absent(tx, &error)? => {
            read(query(), binds)
        }
        result => result,
    }?;
    Ok(rows.into_iter().next())
}

/// 判断数据库错误是否属于 Oracle 缺列（ORA-00904）或表/视图不存在（ORA-00942）。
pub(super) fn missing_schema(error: &DbError) -> bool {
    matches!(error, DbError::Oracle(error) if error.db_error().is_some_and(|error| matches!(error.code(), 904 | 942)))
}

/// 从 `/api/v2/media/{id}/content` 路径中提取并严格校验无前导零的正整数 `media_id`。
fn media_id(path: &str) -> Option<i64> {
    let raw = path
        .strip_prefix("/api/v2/media/")?
        .strip_suffix("/content")?;
    let id = percent_decode(raw)?;
    if id.starts_with('0') || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    id.parse::<i64>()
        .ok()
        .filter(|id| (1..=MAX_SAFE_ID).contains(id))
}

/// 返回统一 404 媒体不存在错误（权限不足与资源缺失统一返回 404 防探测）。
fn missing() -> ApiError {
    ApiError::not_found("媒体不存在")
}

/// 返回统一 50301 媒体存储暂不可用错误，同时供直传与删除模块复用。
pub(super) fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "媒体存储暂不可用")
}

/// 生成合法 `media_id` 对应的规范私有内容访问路径 `/api/v2/media/{media_id}/content`。
pub(crate) fn content_url(media_id: i64) -> Option<String> {
    (1..=MAX_SAFE_ID)
        .contains(&media_id)
        .then(|| format!("/api/v2/media/{media_id}/content"))
}

/// HTTP 处理器：处理 `GET`/`HEAD /api/v2/media/{id}/content` 私有媒体受控读取请求。
/// 完成鉴权、权限查询、存储键合规性复核与 Range 读取，并强制注入防嗅探、禁止缓存与附件下载响应头。
pub(crate) async fn read(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    method: Method,
    config: Option<Extension<LocalStorageConfig>>,
) -> Response {
    let result = async {
        let viewer = interaction_actor(&state, &headers).await?;
        let viewer_id = i64::try_from(viewer)
            .ok()
            .filter(|id| (1..=MAX_SAFE_ID).contains(id))
            .ok_or_else(|| ApiError::unauthorized("Token无效或已过期"))?;
        let media_id = media_id(uri.path()).ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
        let key = match state
            .repository
            .lookup_private_media(viewer_id, media_id)
            .await
        {
            Ok(Lookup::Permitted {
                storage_key,
                access_scope,
            }) => {
                let key = PrivateKey::new(&storage_key, &access_scope).ok_or_else(missing)?;
                if crate::media::reconcile::direct_key(key.as_str()) {
                    // B1.3 直传私有键须严格保持规范化无变形、以 /original 结尾，且路径内嵌的 media_id 与请求一致。
                    let id = media_id.to_string();
                    if key.as_str() != storage_key || !key.as_str().ends_with("/original")
                        || key.as_str().rsplit('/').nth(2) != Some(id.as_str()) {
                        return Err(unavailable());
                    }
                }
                key
            },
            Ok(Lookup::Missing) => return Err(missing()),
            Ok(Lookup::SchemaUnavailable) => return Err(unavailable()),
            Err(_) => return Err(ApiError::server_error("服务器内部错误")),
        };
        let config = config
            .map(|extension| extension.0)
            .unwrap_or_else(|| LocalStorageConfig::from_lookup(|_| None));
        if config.unsupported {
            return Err(unavailable());
        }
        let mut response = read_private(config, &key, &headers, method == Method::HEAD).await;
        match response.status() {
            StatusCode::NOT_FOUND => return Err(missing()),
            StatusCode::SERVICE_UNAVAILABLE => return Err(unavailable()),
            StatusCode::INTERNAL_SERVER_ERROR => {
                return Err(ApiError::server_error("服务器内部错误"));
            }
            StatusCode::RANGE_NOT_SATISFIABLE => {
                // 416 错误封装为统一 API 错误 JSON，但透传底层存储的 Content-Range 以符合 HTTP Range 语义。
                let mut error =
                    ApiError::new(StatusCode::RANGE_NOT_SATISFIABLE, 41601, "请求范围无效")
                        .into_response();
                if let Some(range) = response.headers().get(header::CONTENT_RANGE) {
                    error
                        .headers_mut()
                        .insert(header::CONTENT_RANGE, range.clone());
                }
                return Ok(error);
            }
            StatusCode::OK | StatusCode::PARTIAL_CONTENT => {
                let headers = response.headers_mut();
                // 历史非 B1.3 私有对象强制按二进制流下发，避免浏览器内联执行；并剥离缓存校验头防止共享缓存复用。
                if !key.as_str().contains("/b13/v1/") || !key.as_str().ends_with("/original") {
                    headers.insert(header::CONTENT_TYPE,HeaderValue::from_static("application/octet-stream"));
                }
                headers.insert(
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("attachment"),
                );
                headers.remove(header::ETAG);
                headers.remove(header::LAST_MODIFIED);
            }
            _ => {}
        }
        Ok(response)
    }
    .await;
    let mut response = result.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct Reader {
        oracle_error: Option<i32>,
        table_present: bool,
        owner_schema: bool,
        legacy_reads: Cell<u32>,
    }

    impl Transaction for Reader {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            if sql == crate::direct_extras::contract().sql.private_media_read {
                assert_eq!(binds["viewer_id"], DbValue::I64(42));
                assert_eq!(binds["media_id"], DbValue::I64(3));
                if let Some(code) = self.oracle_error {
                    #[allow(deprecated)]
                    return Err(DbError::Oracle(oracle::Error::OciError(
                        oracle::DbError::new(code, 0, "synthetic", "", ""),
                    )));
                }
                return Ok(vec![]);
            }
            if sql == query() {
                self.legacy_reads.set(self.legacy_reads.get() + 1);
                return Ok(vec![DbRow::new()]);
            }
            let present = if sql.contains("user_tables") {
                self.table_present
            } else {
                assert!(sql.contains("CURRENT_SCHEMA"));
                self.owner_schema
            };
            Ok(present.then(DbRow::new).into_iter().collect())
        }
        fn execute(&self, _: &str, _: BindMap) -> Result<u64, DbError> {
            unreachable!()
        }
        fn commit(&self) -> Result<(), DbError> {
            unreachable!()
        }
        fn rollback(&self) -> Result<(), DbError> {
            unreachable!()
        }
    }

    #[test]
    fn fallback_requires_ora_00942_and_an_absent_attachment_table_in_the_owner_schema() {
        for (code, present, owner_schema, legacy) in [
            (None, false, true, false),
            (Some(904), false, true, false),
            (Some(942), true, true, false),
            (Some(942), false, false, false),
            (Some(942), false, true, true),
        ] {
            let reader = Reader {
                oracle_error: code,
                table_present: present,
                owner_schema,
                legacy_reads: Cell::new(0),
            };
            let result = read_asset(
                &reader,
                BindMap::from([
                    ("viewer_id".into(), DbValue::I64(42)),
                    ("media_id".into(), DbValue::I64(3)),
                ]),
                |sql, binds| reader.query(sql, binds),
            );
            assert_eq!(reader.legacy_reads.get(), u32::from(legacy));
            if legacy {
                assert!(result.unwrap().is_some());
            } else if code.is_none() {
                assert!(result.unwrap().is_none());
            } else {
                assert!(result.is_err());
            }
        }
    }
}
