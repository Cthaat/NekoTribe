use crate::{
    auth::{
        readiness,
        sessions::{access_token, NativeState},
        TokenKind,
    },
    db::pool::OraclePool,
    httpx::{errors::ApiError, response::V2Response},
    storage::{local_http::LocalStorageConfig, s3::multipart},
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, Request},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io;
pub(crate) const PART: u64 = 8_388_608;
pub(crate) const MAX: u64 = 524_288_000;
pub(crate) fn down() -> ApiError {
    super::private_read::unavailable()
}
pub(crate) fn bad() -> ApiError {
    ApiError::bad_request("上传参数无效")
}
pub(crate) fn missing() -> ApiError {
    ApiError::not_found("上传会话不存在")
}
pub(crate) fn conflict() -> ApiError {
    ApiError::conflict("上传收据冲突")
}
pub(crate) fn reply(result: Result<Value, ApiError>) -> Response {
    let mut r = result
        .map(|v| Json(V2Response::ok_with_message(v, "success")))
        .into_response();
    r.headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    r
}
pub(crate) fn binding() -> io::Result<String> {
    let id = std::env::var("STORAGE_S3_STORE_ID").unwrap_or_default();
    if id.is_empty()
        || id.len() > 64
        || !id.as_bytes()[0].is_ascii_alphanumeric()
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
    {
        return Err(io::Error::other("storage binding"));
    }
    Ok(id)
}
#[derive(Clone)]
pub(crate) struct Namespace {
    pub store: String,
    pub stage: String,
    pub original: String,
    pub public: bool,
}
impl Namespace {
    pub fn new(owner: i64, media: i64, id: &str, scope: &str, store: String) -> io::Result<Self> {
        let uuid = uuid::Uuid::parse_str(id).map_err(io::Error::other)?;
        if owner < 1
            || media < 1
            || uuid.get_version_num() != 4
            || uuid.get_variant() != uuid::Variant::RFC4122
            || uuid.to_string() != id
        {
            return Err(io::Error::other("invalid upload identity"));
        }
        let s = format!("b13/v1/{owner}/{media}/{id}");
        let original = match scope {
            "public" => format!("posts/{s}/original"),
            "chat" | "post" => format!("private/{scope}/{s}/original"),
            _ => return Err(io::Error::other("invalid scope")),
        };
        Ok(Self {
            store,
            stage: format!("temp/{s}/source"),
            original,
            public: scope == "public",
        })
    }
    pub fn check(&self, key: &str) -> io::Result<()> {
        let (thumb, medium) = super::preview::variant_keys(&self.original);
        if self.store != binding()?
            || !(key == self.stage
                || key == self.original
                || (self.public && (key == thumb || key == medium)))
        {
            return Err(io::Error::other("storage binding"));
        }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Init {
    pub file_name: String,
    pub mime_type: String,
    pub file_size: u64,
    pub sha256: String,
    pub access_scope: String,
    #[serde(default)]
    pub alt_text: String,
    #[serde(default)]
    pub description: String,
}
impl Init {
    fn validate(&self) -> Result<(), ApiError> {
        let name = &self.file_name;
        let mime = |s: &str| {
            !s.is_empty()
                && s.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$&^_.+-".contains(&b)
                })
        };
        if name.trim().is_empty()
            || name.len() > 255
            || matches!(name.as_str(), "." | "..")
            || name
                .chars()
                .any(|c| matches!(c, '/' | '\\') || c.is_control())
            || self.mime_type.len() > 100
            || !self
                .mime_type
                .split_once('/')
                .is_some_and(|(a, b)| mime(a) && mime(b))
            || !(1..=MAX).contains(&self.file_size)
            || self.sha256.len() != 64
            || !self
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !matches!(self.access_scope.as_str(), "public" | "chat" | "post")
            || self.alt_text.len() > 500
            || self.description.len() > 1000
        {
            return Err(bad());
        }
        Ok(())
    }
}
pub(crate) async fn actor(
    state: &NativeState,
    pool: &OraclePool,
    headers: &HeaderMap,
) -> Result<i64, ApiError> {
    let unauth = || ApiError::unauthorized("登录凭证无效");
    let c = state
        .codec
        .verify(&access_token(headers), TokenKind::Access, (state.clock)())
        .map_err(|_| unauth())?;
    let id = i64::try_from(c.user_id).map_err(|_| unauth())?;
    let (sid, jti) = (c.session_id.clone(), c.jti.clone());
    let active=pool.run_blocking(move |db| Ok(db.query_row_as::<i64>("SELECT NVL(MAX(CASE WHEN u.is_active=1 AND u.status='active' THEN 1 ELSE 0 END),-1) FROM n_auth_sessions s JOIN n_users u ON u.user_id=s.user_id WHERE s.user_id=:1 AND s.session_id=:2 AND s.access_jti=:3 AND s.revoked_at IS NULL AND s.access_token_expires_at>CURRENT_TIMESTAMP",&[&id,&sid,&jti])?)).await.map_err(|_|down())?;
    match active {
        -1 => return Err(unauth()),
        0 => return Err(ApiError::forbidden("账户不可访问")),
        _ => {}
    }
    if state.repository.touch(&c).await.map_err(|_| down())? != 1 {
        return Err(unauth());
    }
    Ok(id)
}
pub(crate) async fn ready(pool: &OraclePool, private: bool) -> Result<(), ApiError> {
    pool.run_blocking(move |db| {
        readiness::check_multipart(db)?;
        if private {
            db.query(super::upload_transaction::PRIVATE_SCOPE_PREFLIGHT_SQL, &[])?;
        }
        Ok(())
    })
    .await
    .map_err(|_| down())
}
pub(crate) async fn body<T: serde::de::DeserializeOwned>(
    req: Request<Body>,
) -> Result<T, ApiError> {
    if req.uri().query().is_some_and(|q| !q.is_empty())
        || !req
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                s.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
    {
        return Err(bad());
    }
    let bytes = to_bytes(req.into_body(), 128 * 1024)
        .await
        .map_err(|_| bad())?;
    serde_json::from_slice(&bytes).map_err(|_| bad())
}
pub(crate) async fn init(State(state): State<NativeState>, req: Request<Body>) -> Response {
    reply(async{
        let pool=req.extensions().get::<OraclePool>().cloned().ok_or_else(down)?;
        let config=req.extensions().get::<LocalStorageConfig>().cloned().ok_or_else(down)?;
        let user=actor(&state,&pool,req.headers()).await?;
        let input:Init=body(req).await?;input.validate()?;
        let private=input.access_scope!="public";
        ready(&pool,private).await?;
        if std::env::var("STORAGE_TYPE").as_deref()==Ok("local") && config.s3.is_none() && !config.unsupported{
            return Ok(json!({"mode":"local","upload_path":if private{"/api/v2/media/private"}else{"/api/v2/media"}}));
        }
        let storage=config.s3.ok_or_else(down)?;
        let store=binding().map_err(|_|down())?;
        let now=DateTime::from_timestamp(Utc::now().timestamp(),0).ok_or_else(down)?;
        let ttl=storage.lifetime(now).map_err(|_|down())?;
        let expires=(now+chrono::Duration::seconds(ttl)).to_rfc3339_opts(SecondsFormat::Secs,true);
        let media=pool.run_blocking(|db|Ok(db.query_row_as::<i64>("SELECT seq_media_id.NEXTVAL FROM dual",&[])?)).await.map_err(|_|down())?;
        let id=uuid::Uuid::new_v4().to_string();
        let ns=Namespace::new(user,media,&id,&input.access_scope,store).map_err(|_|down())?;
        let response=storage.control(&ns,Method::POST,&[("uploads",String::new())],None).await.map_err(|_|down())?;
        let xml=multipart::xml(response,"InitiateMultipartUploadResult").await.map_err(|_|down())?;
        let provider=xml.field("UploadId").map_err(|_|down())?.to_owned();
        if provider.is_empty() || provider.len()>2048 || provider.chars().any(char::is_control){return Err(down())}
        let parts=(0..input.file_size.div_ceil(PART)).map(|i|{
            let len=(input.file_size-i*PART).min(PART);
            json!({"part_number":i+1,"url":storage.part_url(&ns.stage,&provider,i+1,len,now,ttl)})
        }).collect::<Vec<_>>();
        let (row,dbid,pid,deadline)=(ns.clone(),id.clone(),provider.clone(),expires.clone());
        let inserted=pool.run_blocking(move |db|{
            let size=input.file_size as i64;
            let saved=db.execute("INSERT INTO n_media_upload_sessions(upload_id,owner_id,access_scope,file_name,mime_type,expected_size,expected_sha256,alt_text,description,store_id,staging_key,provider_upload_id,state,media_id,expires_at) VALUES(:1,:2,:3,:4,:5,:6,:7,:8,:9,:10,:11,:12,'open',:13,TO_TIMESTAMP(:14,'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'))",&[&dbid,&user,&input.access_scope,&input.file_name,&input.mime_type,&size,&input.sha256,&input.alt_text,&input.description,&row.store,&row.stage,&pid,&media,&deadline]);
            if saved.is_err(){db.rollback()?;return Ok(false)}
            db.commit()?; Ok(true)
        }).await;
        match inserted{Ok(true)=>Ok(json!({"mode":"s3","upload_id":id,"expires_at":expires,"part_size":PART,"parts":parts})),
            Ok(false)=>{let _=storage.control(&ns,Method::DELETE,&[("uploadId",provider)],None).await;Err(down())},
            Err(_)=>Err(down())}
    }.await)
}
