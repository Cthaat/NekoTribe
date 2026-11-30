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
        oracle::{BindMap, DbError},
        pool::OraclePool,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::query,
    group_membership::{GROUP, MEMBER},
    httpx::{errors::ApiError, response::V2Response},
};

const MAX_BODY: usize = 400000;
const LOCK_DOC: &str = "SELECT revision FROM n_group_knowledge_docs
    WHERE group_id=:group_id AND doc_id=:doc_id FOR UPDATE";
const UTC: &str = r#"SELECT TO_CHAR(CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP(6)),
    'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS UTC_NOW FROM dual"#;
const CREATE: &str = r#"INSERT INTO n_group_knowledge_docs
    (group_id,doc_id,title,content,revision,created_at,updated_at)
    VALUES (:group_id,:doc_id,:title,:content,1,
      TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6'),
      TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6'))"#;
const UPDATE_TITLE: &str = r#"UPDATE n_group_knowledge_docs
    SET title=:title,revision=revision+1,
      updated_at=TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
    WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:revision"#;
const UPDATE_CONTENT: &str = r#"UPDATE n_group_knowledge_docs
    SET title=COALESCE(:title,title),content=:content,revision=revision+1,
      updated_at=TO_TIMESTAMP(:utc_now,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
    WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:revision"#;
const DELETE: &str = "DELETE FROM n_group_knowledge_docs WHERE group_id=:group_id
    AND doc_id=:doc_id AND revision=:revision";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewDocument {
    title: String,
    content: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    revision: i64,
    #[serde(default, deserialize_with = "present_text")]
    title: Option<String>,
    #[serde(default, deserialize_with = "present_text")]
    content: Option<String>,
}

fn present_text<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

#[derive(Serialize)]
struct Deleted {
    doc_id: i64,
}

#[derive(Serialize)]
#[serde(untagged)]
enum MutationResult {
    Changed(Detail),
    Deleted(Deleted),
}

enum Mutation {
    Create(NewDocument),
    Patch { doc: i64, patch: Patch },
    Delete { doc: i64, revision: i64 },
}

impl Mutation {
    fn target(&self) -> Option<(i64, i64)> {
        match self {
            Self::Create(_) => None,
            Self::Patch { doc, patch } => Some((*doc, patch.revision)),
            Self::Delete { doc, revision } => Some((*doc, *revision)),
        }
    }
}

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

fn patch_in(
    db: &oracle::Connection,
    tx: &OracleTx<'_>,
    group: i64,
    doc: i64,
    patch: Patch,
) -> Result<MutationResult> {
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

fn delete_in(tx: &OracleTx<'_>, group: i64, doc: i64, revision: i64) -> Result<MutationResult> {
    let mut binds = store::doc_binds(group, doc);
    binds.insert("revision".into(), DbValue::I64(revision));
    if tx.execute(DELETE, binds)?.rows_affected != 1 {
        return Err(Failure::Unavailable);
    }
    Ok(MutationResult::Deleted(Deleted { doc_id: doc }))
}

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
            let rows = query(db, GROUP, store::group_binds(group))?;
            if rows.is_empty() {
                return Err(Failure::Hidden);
            }
            if rows.len() != 1 {
                return Err(Failure::Unavailable);
            }
            query(db, MEMBER, store::member_binds(group, actor))?;
            store::require_session(db, &session)?;
            store::require_owner(db, group, actor)?;
            check_knowledge_docs(db)?;
            if let Some((doc, revision)) = mutation.target() {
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

fn delete_revision(query: Option<&str>) -> Option<i64> {
    let mut pairs = url::form_urlencoded::parse(query?.as_bytes());
    let (name, revision) = pairs.next()?;
    if name != "revision" || pairs.next().is_some() {
        return None;
    }
    id(&revision)
}

async fn create_input(request: Request<Body>) -> std::result::Result<NewDocument, ApiError> {
    let data: NewDocument = body(request).await?;
    if !store::valid_text(&data.title, store::MAX_TITLE)
        || !store::valid_text(&data.content, store::MAX_CONTENT)
    {
        return Err(invalid());
    }
    Ok(data)
}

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
            (axum::http::Method::POST, None) if !has_query => {
                Mutation::Create(create_input(request).await?)
            }
            (axum::http::Method::PATCH, Some(doc)) if !has_query => Mutation::Patch {
                doc,
                patch: patch_input(request).await?,
            },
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
