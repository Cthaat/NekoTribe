// 群组知识文档的写操作（POST 创建、PATCH 局部更新、DELETE 乐观锁删除）HTTP 处理器与 Oracle 事务模块。
// 上游由 `group_docs::router` 挂载；下游借助 `group_membership` 的行锁 SQL、`group_docs_store` 的权限校验与 `OracleTx` 完成 CLOB 写入。
// 关键不变量：事务内严格按「群组行 -> 成员行 -> 目标文档行（FOR UPDATE）」顺序加锁，校验当前活跃群主与乐观锁 `revision`，
// 并在加锁前后及提交前多点复核会话活跃性，防止并发转让群主或会话吊销引发越权写入。

use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, State},
    http::{header, Request},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use super::{
    candidate_session::{self, Session},
    group_docs::{id, invalid, keys, response, COLLECTION, ITEM},
    group_docs_store::{self as store, Detail, Failure, Result, MAX_ID},
    translation::http_error_at,
};
use crate::{
    auth::{
        readiness_b23::check_knowledge_docs,
        sessions::{access_token, NativeState},
    },
    db::{
        oracle::BindMap,
        pool::OraclePool,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::query,
    group_membership::{GROUP, MEMBER},
    httpx::{errors::ApiError, response::V2Response},
};

/// 写请求 JSON 请求体上限（约 400KB，为 JSON 转义后的 64KB 正文预留空间）。
const MAX_BODY: usize = 400000;
/// 对目标知识文档行加排他锁并读取当前乐观锁版本号，防止并发更新覆盖。
const LOCK_DOC: &str = "SELECT revision FROM n_group_knowledge_docs
    WHERE group_id=:group_id AND doc_id=:doc_id FOR UPDATE";
/// 从 Oracle 提取微秒级 UTC 当前时间，保证多节点写入时间戳口径一致。
const UTC: &str = r#"SELECT TO_CHAR(CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP(6)),
    'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS UTC_NOW FROM dual"#;
/// 插入新知识文档（初始 `revision = 1`，CLOB 正文通过 `execute_clob` 绑定）。
const CREATE: &str = r#"INSERT INTO n_group_knowledge_docs
    (group_id,doc_id,title,content,revision,created_at,updated_at)
    VALUES (:group_id,:doc_id,:title,:content,1,
      TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6'),
      TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6'))"#;
/// 仅更新文档标题并递增版本号（不触碰 CLOB 正文列）。
const UPDATE_TITLE: &str = r#"UPDATE n_group_knowledge_docs
    SET title=:title,revision=revision+1,
      updated_at=TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
    WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:revision"#;
/// 更新 CLOB 正文（及可选标题）并递增版本号。
const UPDATE_CONTENT: &str = r#"UPDATE n_group_knowledge_docs
    SET title=COALESCE(:title,title),content=:content,revision=revision+1,
      updated_at=TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
    WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:revision"#;
/// 按乐观锁版本号精确删除目标知识文档。
const DELETE: &str = "DELETE FROM n_group_knowledge_docs WHERE group_id=:group_id
    AND doc_id=:doc_id AND revision=:revision";

/// 创建知识文档的 JSON 请求载荷，禁止未知字段。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewDocument {
    title: String,
    content: String,
}

/// 局部更新知识文档的 JSON 请求载荷：`revision` 必填，`title`/`content` 至少提供其一且禁止显式 `null`。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    revision: i64,
    #[serde(default, deserialize_with = "present_text")]
    title: Option<String>,
    #[serde(default, deserialize_with = "present_text")]
    content: Option<String>,
}

/// 当可选文本字段显式出现时强制要求其为字符串，拒绝 `null`。
fn present_text<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

/// 删除成功返回的被删文档 ID 载荷。
#[derive(Serialize)]
struct Deleted {
    doc_id: i64,
}

/// 写操作统一响应体：创建/更新直接返回文档详情，删除返回 `{ doc_id }`。
#[derive(Serialize)]
#[serde(untagged)]
enum MutationResult {
    Changed(Detail),
    Deleted(Deleted),
}

/// 解析后的内部写操作指令。
enum Mutation {
    Create(NewDocument),
    Patch { doc: i64, patch: Patch },
    Delete { doc: i64, revision: i64 },
}

impl Mutation {
    /// 返回需要行锁和乐观锁核验的目标 `(doc_id, expected_revision)`；创建操作返回 `None`。
    fn target(&self) -> Option<(i64, i64)> {
        match self {
            Self::Create(_) => None,
            Self::Patch { doc, patch } => Some((*doc, patch.revision)),
            Self::Delete { doc, revision } => Some((*doc, *revision)),
        }
    }
}

/// 获取数据库当前 UTC 时间字符串，作为新建/更新的时间戳绑定值。
fn now(db: &oracle::Connection) -> Result<DbValue> {
    let rows = query(db, UTC, BindMap::new())?;
    let [row] = rows.as_slice() else {
        return Err(Failure::Unavailable);
    };
    row.get("UTC_NOW")
        .and_then(DbValue::as_str)
        .filter(|value| !value.is_empty())
        .map(|value| DbValue::String(value.to_owned()))
        .ok_or(Failure::Unavailable)
}

/// 锁定目标文档行并返回当前 `revision`；文档不存在时返回 `Ok(None)`。
fn lock_target(db: &oracle::Connection, group: i64, doc: i64) -> Result<Option<i64>> {
    let rows = query(db, LOCK_DOC, store::doc_binds(group, doc))?;
    let [row] = rows.as_slice() else {
        return if rows.is_empty() {
            Ok(None)
        } else {
            Err(Failure::Unavailable)
        };
    };
    row.get("REVISION")
        .and_then(DbValue::as_i64)
        .filter(|n| store::id_value(*n))
        .map(Some)
        .ok_or(Failure::Unavailable)
}

/// 在事务内从序列申请新 `doc_id`、插入文档及 CLOB 正文并回读落盘详情。
fn create_in(
    db: &oracle::Connection,
    tx: &OracleTx<'_>,
    group: i64,
    input: NewDocument,
) -> Result<MutationResult> {
    let rows = query(
        db,
        "SELECT seq_group_knowledge_docs.NEXTVAL AS DOC_ID FROM dual",
        BindMap::new(),
    )?;
    let doc = rows
        .first()
        .and_then(|row| row.get("DOC_ID"))
        .and_then(DbValue::as_i64)
        .filter(|id| store::id_value(*id))
        .ok_or(Failure::Unavailable)?;
    let mut binds = store::doc_binds(group, doc);
    binds.insert("title".into(), DbValue::String(input.title));
    binds.insert("utc_now".into(), now(db)?);
    if tx.execute_clob(CREATE, binds, "content", &input.content)? != 1 {
        return Err(Failure::Unavailable);
    }
    Ok(MutationResult::Changed(store::read_detail(db, group, doc)?))
}

/// 在事务内执行乐观锁局部更新：按是否变更 `content` 分走 CLOB 更新或纯标题更新，完成后回读详情。
fn patch_in(
    db: &oracle::Connection,
    tx: &OracleTx<'_>,
    group: i64,
    doc: i64,
    patch: Patch,
) -> Result<MutationResult> {
    // 版本号已达上限时拒绝继续递增，避免超出 `MAX_ID` 边界。
    if patch.revision == MAX_ID {
        return Err(Failure::Conflict);
    }
    let mut binds = store::doc_binds(group, doc);
    binds.extend([
        ("revision".into(), DbValue::I64(patch.revision)),
        (
            "title".into(),
            patch.title.map_or(DbValue::Null, DbValue::String),
        ),
        ("utc_now".into(), now(db)?),
    ]);
    let affected = match patch.content {
        Some(content) => tx.execute_clob(UPDATE_CONTENT, binds, "content", &content)?,
        None => tx.execute(UPDATE_TITLE, binds)?.rows_affected,
    };
    if affected != 1 {
        return Err(Failure::Unavailable);
    }
    Ok(MutationResult::Changed(store::read_detail(db, group, doc)?))
}

/// 在事务内按群组、文档 ID 与版本号精准删除文档。
fn delete_in(tx: &OracleTx<'_>, group: i64, doc: i64, revision: i64) -> Result<MutationResult> {
    let mut binds = store::doc_binds(group, doc);
    binds.insert("revision".into(), DbValue::I64(revision));
    if tx.execute(DELETE, binds)?.rows_affected != 1 {
        return Err(Failure::Unavailable);
    }
    Ok(MutationResult::Deleted(Deleted { doc_id: doc }))
}

/// 执行知识文档写事务：按固定顺序锁定群组、成员与目标文档，校验群主与乐观锁，并在关键节点反复核验会话活跃性。
async fn write(
    pool: &OraclePool,
    session: Session,
    group: i64,
    mutation: Mutation,
) -> Result<MutationResult> {
    pool.run_blocking(move |db| {
        let tx = OracleTx::new(db);
        let result = (|| {
            store::require_session(db, &session)?;
            let actor = store::actor(&session)?;
            // 先按群组 -> 成员顺序获取行锁，串行化与群主转让/踢人等成员变更的并发竞争。
            let rows = query(db, GROUP, store::group_binds(group))?;
            if rows.is_empty() {
                return Err(Failure::Hidden);
            }
            if rows.len() != 1 {
                return Err(Failure::Unavailable);
            }
            query(db, MEMBER, store::member_binds(group, actor))?;
            // 拿锁后复查会话和最新群主身份，再检查知识文档表结构就绪。
            store::require_session(db, &session)?;
            store::require_owner(db, group, actor)?;
            check_knowledge_docs(db)?;
            if let Some((doc, revision)) = mutation.target() {
                // 对更新/删除目标加行级锁后比对期望 `revision`，防止丢失更新。
                let current = lock_target(db, group, doc)?;
                store::require_session(db, &session)?;
                if current.ok_or(Failure::Hidden)? != revision {
                    return Err(Failure::Conflict);
                }
            } else {
                store::require_session(db, &session)?;
            }
            let data = match mutation {
                Mutation::Create(input) => create_in(db, &tx, group, input),
                Mutation::Patch { doc, patch } => patch_in(db, &tx, group, doc, patch),
                Mutation::Delete { doc, revision } => delete_in(&tx, group, doc, revision),
            }?;
            // 提交前最终复核会话状态，避免会话在 DML 执行期间被吊销。
            store::require_session(db, &session)?;
            Ok(data)
        })();
        match result {
            Ok(data) => {
                if let Err(error) = tx.commit() {
                    let _ = tx.rollback();
                    return Err(error);
                }
                Ok(Ok(data))
            }
            Err(error) => {
                tx.rollback()?;
                Ok(Err(error))
            }
        }
    })
    .await?
}

/// 强制校验 `Content-Type: application/json` 并在 `MAX_BODY` 字节限制内反序列化请求体。
async fn body<T: DeserializeOwned>(request: Request<Body>) -> std::result::Result<T, ApiError> {
    let json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if !json {
        return Err(invalid());
    }
    let raw = to_bytes(request.into_body(), MAX_BODY)
        .await
        .map_err(|_| invalid())?;
    serde_json::from_slice(&raw).map_err(|_| invalid())
}

/// 解析 DELETE 查询参数：仅允许单一合法正整数参数 `revision`。
fn delete_revision(query: Option<&str>) -> Option<i64> {
    let mut pairs = url::form_urlencoded::parse(query?.as_bytes());
    let (name, revision) = pairs.next()?;
    if name != "revision" || pairs.next().is_some() {
        return None;
    }
    id(&revision)
}

/// 解析并校验新建文档载荷的标题与正文非空及长度限制。
async fn create_input(request: Request<Body>) -> std::result::Result<NewDocument, ApiError> {
    let data: NewDocument = body(request).await?;
    if !store::valid_text(&data.title, store::MAX_TITLE)
        || !store::valid_text(&data.content, store::MAX_CONTENT)
    {
        return Err(invalid());
    }
    Ok(data)
}

/// 解析并校验局部更新载荷：版本号合法、`title`/`content` 至少提供一项且提供项均合规。
async fn patch_input(request: Request<Body>) -> std::result::Result<Patch, ApiError> {
    let patch: Patch = body(request).await?;
    if !store::id_value(patch.revision)
        || (patch.title.is_none() && patch.content.is_none())
        || patch
            .title
            .as_deref()
            .is_some_and(|s| !store::valid_text(s, store::MAX_TITLE))
        || patch
            .content
            .as_deref()
            .is_some_and(|s| !store::valid_text(s, store::MAX_CONTENT))
    {
        return Err(invalid());
    }
    Ok(patch)
}

/// 知识文档统一写入口处理器：根据 HTTP 方法与路径键分派创建、局部更新或删除操作。
pub(super) async fn mutate(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<OraclePool>>,
    request: Request<Body>,
) -> Response {
    let method = request.method().clone();
    let path = if method == axum::http::Method::POST {
        COLLECTION
    } else {
        ITEM
    };
    let token = access_token(request.headers());
    let parsed = async {
        let session = candidate_session::claims(&state, &token)?;
        let (group, doc) = keys(uri.path()).ok_or_else(invalid)?;
        let has_query = uri.query().is_some_and(|query| !query.is_empty());
        let operation = match (method, doc) {
            // POST 仅作用于集合路径且禁止附加查询参数。
            (axum::http::Method::POST, None) if !has_query => {
                Mutation::Create(create_input(request).await?)
            }
            // PATCH 仅作用于单篇路径且禁止附加查询参数。
            (axum::http::Method::PATCH, Some(doc)) if !has_query => Mutation::Patch {
                doc,
                patch: patch_input(request).await?,
            },
            // DELETE 通过 query 传递乐观锁 `revision`，且严格要求请求体为空。
            (axum::http::Method::DELETE, Some(doc)) => {
                let revision = delete_revision(uri.query()).ok_or_else(invalid)?;
                let raw = to_bytes(request.into_body(), 1)
                    .await
                    .map_err(|_| invalid())?;
                if !raw.is_empty() {
                    return Err(invalid());
                }
                Mutation::Delete { doc, revision }
            }
            _ => return Err(invalid()),
        };
        Ok::<_, ApiError>((session, group, operation))
    }
    .await;
    let (session, group, operation) = match parsed {
        Ok(values) => values,
        Err(error) => return http_error_at(path, error),
    };
    let Some(Extension(pool)) = pool else {
        return response(path, Failure::Unavailable);
    };
    match write(&pool, session, group, operation).await {
        Ok(value) => Json(V2Response::ok(value)).into_response(),
        Err(error) => response(path, error),
    }
}
