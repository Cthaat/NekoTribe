// B1.3 大文件 S3 分片直传初始化与公共原语模块。
// 提供 `POST /api/v2/media/uploads/init` 处理器（本地模式下返回降级直传路径，S3 模式下创建多段上传
// 并签发各分片预签名 URL、持久化 `n_media_upload_sessions`），以及供 complete/promotion/reconcile
// 复用的命名空间隔离规则、强一致会话鉴权与请求校验函数。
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
/// 单分片固定大小（8 MiB），也是签发各分片预签名 URL 与校验分片长度的基准。
pub(crate) const PART: u64 = 8_388_608;
/// 单文件直传允许的最大字节数（500 MiB）。
pub(crate) const MAX: u64 = 524_288_000;
/// 统一返回 503 存储暂不可用错误。
pub(crate) fn down() -> ApiError {
    super::private_read::unavailable()
}
/// 统一返回 400 上传参数无效错误。
pub(crate) fn bad() -> ApiError {
    ApiError::bad_request("上传参数无效")
}
/// 统一返回 404 上传会话不存在错误。
pub(crate) fn missing() -> ApiError {
    ApiError::not_found("上传会话不存在")
}
/// 统一返回 409 上传分片收据冲突错误。
pub(crate) fn conflict() -> ApiError {
    ApiError::conflict("上传收据冲突")
}
/// 将直传接口结果封装为 V2 响应并强制附加 `cache-control: private, no-store`。
pub(crate) fn reply(result: Result<Value, ApiError>) -> Response {
    let mut r = result
        .map(|v| Json(V2Response::ok_with_message(v, "success")))
        .into_response();
    r.headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    r
}
/// 读取并校验 `STORAGE_S3_STORE_ID`，将上传会话严格绑定到具体 S3 存储实例。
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
/// 单次 B1.3 上传会话的隔离对象命名空间，约束暂存键、最终原图键及允许访问的派生变体键集合。
#[derive(Clone)]
pub(crate) struct Namespace {
    pub store: String,
    pub stage: String,
    pub original: String,
    pub public: bool,
}
impl Namespace {
    /// 根据归属用户、预分配媒体 ID、标准 UUIDv4 上传 ID 与作用域构造命名空间，拒绝非法 ID 或作用域。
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
    /// 在 S3 操作前校对目标对象键归属于当前会话命名空间且存储实例绑定未漂移。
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
/// 初始化直传请求体，开启 `deny_unknown_fields` 禁止未声明字段注入。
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
    /// 校验文件名、MIME 语法、文件体积上限、64 位小写 SHA-256、作用域枚举与文本元数据长度。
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
/// 校验直传接口调用者：除验证 Access Token 与刷新会话外，实时查库核对会话未吊销且账号处于启用状态。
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
    // -1 表示会话不存在/已吊销/过期（401）；0 表示账号已停用或封禁（403）；1 表示有效放行。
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
/// 检查多段上传表结构（及私有上传场景下的私有作用域表结构）是否已完成迁移。
pub(crate) async fn ready(pool: &OraclePool, private: bool) -> Result<(), ApiError> {
    pool.run_blocking(move |db| {
        readiness::check_multipart(db)?;
        if private {
            readiness::check_private_scope(db)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| down())
}
/// 严格解析 JSON 请求体：禁止附加查询串、强制 `Content-Type: application/json` 且体积不超过 128 KiB。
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
/// HTTP 处理器：初始化媒体直传会话。
/// 本地存储模式返回传统表单上传路径；S3 模式申请 `media_id`、发起多段上传、签发各分片 URL 并落库会话记录。
pub(crate) async fn init(State(state): State<NativeState>, req: Request<Body>) -> Response {
    reply(async{
        let pool=req.extensions().get::<OraclePool>().cloned().ok_or_else(down)?;
        let config=req.extensions().get::<LocalStorageConfig>().cloned().ok_or_else(down)?;
        let user=actor(&state,&pool,req.headers()).await?;
        let input:Init=body(req).await?;input.validate()?;
        let private=input.access_scope!="public";
        ready(&pool,private).await?;
        // 仅部署本地存储且未启用 S3 时，告知客户端回退至对应的本地 multipart 上传接口。
        if std::env::var("STORAGE_TYPE").as_deref()==Ok("local") && config.s3.is_none() && !config.unsupported{
            return Ok(json!({"mode":"local","upload_path":if private{"/api/v2/media/private"}else{"/api/v2/media"}}));
        }
        let storage=config.s3.ok_or_else(down)?;
        let store=binding().map_err(|_|down())?;
        // 统一以整秒 UTC 时间戳计算签名有效期，保证与数据库 `TO_TIMESTAMP` 精度一致。
        let now=DateTime::from_timestamp(Utc::now().timestamp(),0).ok_or_else(down)?;
        let ttl=storage.lifetime(now).map_err(|_|down())?;
        let expires=(now+chrono::Duration::seconds(ttl)).to_rfc3339_opts(SecondsFormat::Secs,true);
        let media=pool.run_blocking(|db|Ok(db.query_row_as::<i64>("SELECT seq_media_id.NEXTVAL FROM dual",&[])?)).await.map_err(|_|down())?;
        let id=uuid::Uuid::new_v4().to_string();
        let ns=Namespace::new(user,media,&id,&input.access_scope,store).map_err(|_|down())?;
        // 先向 S3 注册多段上传拿到 provider UploadId，再按 8 MiB 分片生成预签名 PUT URL。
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
        // 若数据库确认写入失败（Ok(false)），立即中止 S3 多段上传避免留下孤儿分片会话。
        match inserted{Ok(true)=>Ok(json!({"mode":"s3","upload_id":id,"expires_at":expires,"part_size":PART,"parts":parts})),
            Ok(false)=>{let _=storage.control(&ns,Method::DELETE,&[("uploadId",provider)],None).await;Err(down())},
            Err(_)=>Err(down())}
    }.await)
}
