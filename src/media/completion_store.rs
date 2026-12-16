// S3 直传上传会话（`n_media_upload_sessions`）的数据库状态机与租约持久化层。
// 核心职责：校验客户端分片回执指纹、通过行锁与乐观租约纪元（`lease_epoch`）原子认领 `verifying` 租约、
// 支持已完成会话的同指纹幂等重放，以及在校验完成后原子提交状态迁移与 `n_media_assets` 资产记录。
// 上游由 `complete::complete` 驱动，下游协同 `promotion::validate` 与 `upload_transaction::insert_reserved`。

use super::{
    direct_upload::{bad, binding, conflict, down, missing, Namespace, MAX, PART},
    upload_transaction::{MediaAccess, MediaUpload, PrivateScope},
};
use crate::{
    auth::{
        session_repository::{row_number, row_text},
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 客户端提交的分片完成回执载荷，拒绝未知字段以保证契约严格性。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Receipt {
    pub parts: Vec<Part>,
}

/// 单个已上传分片的编号与对象存储返回的引号包裹 ETag。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Part {
    pub part_number: u64,
    pub etag: String,
}

impl Receipt {
    /// 校验分片列表顺序与 ETag 格式，并计算用于幂等与冲突判定的 SHA-256 指纹。
    pub fn fingerprint(&self) -> Result<String, ApiError> {
        // 按最大文件 500 MiB / 8 MiB 分片上限限制分片数为 1..=63。
        if self.parts.is_empty() || self.parts.len() > 63 {
            return Err(bad());
        }
        let mut pairs = Vec::new();
        for (i, p) in self.parts.iter().enumerate() {
            // 要求 ETag 严格被双引号包裹、非空、不含引号/换行，且分片号必须从 1 连续递增。
            let inner = p
                .etag
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .ok_or_else(bad)?;
            if inner.is_empty()
                || inner.contains(['"', '\r', '\n'])
                || p.etag.chars().count() > 256
                || p.part_number != i as u64 + 1
            {
                return Err(bad());
            }
            pairs.push((p.part_number, &p.etag));
        }
        // 将规范化的 `(part_number, etag)` 序列序列化为 JSON 后求 SHA-256 摘要。
        Ok(hex::encode(Sha256::digest(
            serde_json::to_vec(&pairs).map_err(|_| bad())?,
        )))
    }
}

/// 认领直传会话后的分支结果：继续校验晋升、直接重放既有响应，或拒绝请求。
pub(crate) enum Claim {
    /// 成功获取校验租约，携带会话上下文进入 S3 合并与校验流程。
    Proceed(Session),
    /// 会话此前已完成且回执指纹一致，直接返回已持久化的媒体 JSON。
    Replay(Value),
    /// 会话缺失、过期、参数非法或存在并发/回执冲突。
    Denied(ApiError),
}

/// 已持有 Oracle 校验租约的直传会话快照，贯穿 `promotion::validate` 与 `finish`/`transition`。
#[derive(Clone)]
pub(crate) struct Session {
    /// 为 `true` 表示本次是从已过期的 `verifying` 租约接管恢复，不允许再退回 `open`。
    pub recovering: bool,
    pub id: String,
    pub media: i64,
    pub owner: i64,
    pub scope: String,
    pub file_name: String,
    pub size: u64,
    pub digest: String,
    pub alt: Option<String>,
    pub description: Option<String>,
    pub provider: String,
    pub ns: Namespace,
    /// 本次 CAS 递增后的租约纪元号，用于防护并发覆盖。
    pub epoch: i64,
    /// 当前绑定的分片回执 SHA-256 指纹。
    pub fingerprint: String,
}

/// 构造按 `owner_id` 与 `upload_id` 查询会话的基础绑定参数。
fn binds(owner: i64, id: &str) -> BindMap {
    BindMap::from([
        ("owner".into(), DbValue::I64(owner)),
        ("id".into(), DbValue::String(id.into())),
    ])
}

/// 锁定上传会话行并在数据库侧以 UTC 时钟计算会话是否过期（`expired`）及租约是否仍在生效（`busy`）。
const SESSION:&str="SELECT s.*,CASE WHEN s.expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END expired,
CASE WHEN s.lease_until>SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END busy FROM n_media_upload_sessions s WHERE owner_id=:owner AND upload_id=:id FOR UPDATE";

/// 查询会话关联的已就绪媒体资产并序列化为对外响应 JSON（供 `complete` 状态幂等重放）。
fn asset(
    db: &oracle::Connection,
    session: &DbRow,
    policy: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    let rows=query(db,"SELECT * FROM n_media_assets WHERE media_id=:id AND owner_user_id=:owner AND status='ready'",BindMap::from([
        ("id".into(),DbValue::I64(row_number(session,"MEDIA_ID"))),("owner".into(),DbValue::I64(row_number(session,"OWNER_ID")))]))?;
    rows.first()
        .map(|r| {
            crate::auth::session_repository::upload_media_json(
                r,
                (row_text(session, "ACCESS_SCOPE") == "public").then_some(policy),
            )
            .map_err(|_| DbError::SchemaNotReady)
        })
        .transpose()
}

/// 原子认领指定上传会话的 5 分钟校验租约；若已完成则按指纹决定幂等重放或报 409 冲突。
pub(crate) fn claim(
    db: &oracle::Connection,
    id: &str,
    owner: i64,
    fp: String,
    count: u64,
    policy: &StorageUrlPolicy,
) -> Result<Claim, DbError> {
    let rows = query(db, SESSION, binds(owner, id))?;
    let Some(row) = rows.first() else {
        return Ok(Claim::Denied(missing()));
    };
    let state = row_text(row, "STATE");
    let scope = row_text(row, "ACCESS_SCOPE");
    // 私有作用域会话需确认数据库已部署私有媒体相关表结构。
    if scope != "public" {
        crate::auth::readiness::check_private_scope(db)?;
    }
    // 已完成会话：仅当资产仍存在且回执指纹完全一致时才允许幂等重放。
    if state == "complete" {
        let value = asset(db, row, policy)?;
        return Ok(match value {
            None => Claim::Denied(missing()),
            Some(_) if row_text(row, "RECEIPT_SHA256") != fp => Claim::Denied(conflict()),
            Some(v) => Claim::Replay(v),
        });
    }
    // 已拒绝、已过期，或 open 状态但超过截止时间的会话不再接受完成提交。
    if matches!(state.as_str(), "rejected" | "expired")
        || (state == "open" && row_number(row, "EXPIRED") == 1)
    {
        return Ok(Claim::Denied(missing()));
    }
    // 处于 verifying 状态时，若指纹不同或前序租约尚未过期（busy=1），一律返回冲突。
    if state == "verifying"
        && (row_text(row, "RECEIPT_SHA256") != fp || row_number(row, "BUSY") == 1)
    {
        return Ok(Claim::Denied(conflict()));
    }
    let size =
        u64::try_from(row_number(row, "EXPECTED_SIZE")).map_err(|_| DbError::SchemaNotReady)?;
    if !(1..=MAX).contains(&size) || !matches!(state.as_str(), "open" | "verifying") {
        return Err(DbError::SchemaNotReady);
    }
    // 分片总数必须与初始化声明的文件大小按 8 MiB 向上取整严格一致。
    if count != size.div_ceil(PART) {
        return Ok(Claim::Denied(bad()));
    }
    let media = row_number(row, "MEDIA_ID");
    let ns = Namespace::new(owner, media, id, &scope, row_text(row, "STORE_ID"))
        .map_err(|_| DbError::SchemaNotReady)?;
    // 校验当前实例绑定的 S3 存储标识及持久化 staging key 是否与推导命名空间一致。
    if binding().ok().as_ref() != Some(&ns.store) || ns.stage != row_text(row, "STAGING_KEY") {
        return Ok(Claim::Denied(down()));
    }
    let old = row_number(row, "LEASE_EPOCH");
    let epoch = old.checked_add(1).ok_or(DbError::SchemaNotReady)?;
    // 通过 lease_epoch 与时间窗双重 CAS 条件更新为 verifying 并续签 5 分钟租约。
    let changed=db.execute("UPDATE n_media_upload_sessions SET state='verifying',lease_epoch=:1,receipt_sha256=:2,lease_until=SYS_EXTRACT_UTC(SYSTIMESTAMP)+INTERVAL '5' MINUTE WHERE upload_id=:3 AND owner_id=:4 AND lease_epoch=:5 AND ((state='open' AND expires_at>SYS_EXTRACT_UTC(SYSTIMESTAMP)) OR (state='verifying' AND receipt_sha256=:6 AND lease_until<=SYS_EXTRACT_UTC(SYSTIMESTAMP)))",&[&epoch,&fp,&id,&owner,&old,&fp])?.row_count()?;
    if changed != 1 {
        return Ok(Claim::Denied(if state == "open" {
            missing()
        } else {
            conflict()
        }));
    }
    let optional = |key| row.get(key).and_then(DbValue::as_str).map(str::to_string);
    let job = Session {
        recovering: state == "verifying",
        id: id.into(),
        media,
        owner,
        scope,
        file_name: row_text(row, "FILE_NAME"),
        size,
        digest: row_text(row, "EXPECTED_SHA256"),
        alt: optional("ALT_TEXT"),
        description: optional("DESCRIPTION"),
        provider: row_text(row, "PROVIDER_UPLOAD_ID"),
        ns,
        epoch,
        fingerprint: fp,
    };
    db.commit()?;
    Ok(Claim::Proceed(job))
}

/// 在当前事务内按租约纪元、指纹与未过期条件执行状态迁移（`verifying -> open/rejected/complete`）。
/// 调用方负责最终 `commit` 或 `rollback`。
pub(crate) fn transition(db: &oracle::Connection, s: &Session, state: &str) -> Result<(), DbError> {
    // 恢复态会话可能已在 S3 完成分片合并，严禁回退为 `open` 接受新回执。
    if state == "open" && s.recovering {
        return Err(DbError::SchemaNotReady);
    }
    // 回退到 `open` 时清空 `receipt_sha256`，否则保留已绑定指纹供后续审计/重放比对。
    let n=db.execute("UPDATE n_media_upload_sessions SET state=:1, lease_until=NULL,receipt_sha256=CASE WHEN :2='open' THEN NULL ELSE receipt_sha256 END WHERE upload_id=:3 AND owner_id=:4 AND state='verifying' AND lease_epoch=:5 AND receipt_sha256=:6 AND lease_until>SYS_EXTRACT_UTC(SYSTIMESTAMP)",&[&state,&state,&s.id,&s.owner,&s.epoch,&s.fingerprint])?.row_count()?;
    if n != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

impl Session {
    /// 根据已验证的 MIME 与媒体大类构造待写入 `n_media_assets` 的 `MediaUpload` 元数据。
    pub fn upload(
        &self,
        mime: String,
        kind: String,
        policy: &StorageUrlPolicy,
    ) -> Result<MediaUpload, ApiError> {
        // 按访问作用域生成私有作用域标记或经 URL 策略归一化的公开访问地址。
        let access = match self.scope.as_str() {
            "chat" => MediaAccess::Private(PrivateScope::Chat),
            "post" => MediaAccess::Private(PrivateScope::Post),
            "public" => MediaAccess::Public(
                policy
                    .normalize_avatar(&format!("/storage/{}", self.ns.original))
                    .map_err(|_| down())?,
            ),
            _ => return Err(down()),
        };
        Ok(MediaUpload {
            user_id: self.owner,
            size: self.size as i64,
            key: self.ns.original.clone(),
            access,
            filename: self.file_name.clone(),
            media_type: kind,
            mime_type: mime,
            width: None,
            height: None,
            duration: None,
            thumbnail_url: None,
            preview: None,
            alt_text: self.alt.clone(),
            description: self.description.clone(),
        })
    }
}

/// 原子完成上传会话：将状态置为 `complete`、按预留 `media_id` 插入资产行并提交事务。
pub(crate) fn finish(
    db: &oracle::Connection,
    s: &Session,
    input: &MediaUpload,
    policy: &StorageUrlPolicy,
) -> Result<Value, DbError> {
    transition(db, s, "complete")?;
    let row = super::upload_transaction::insert_reserved(db, s.media, input)?;
    let value =
        crate::auth::session_repository::upload_media_json(&row, s.ns.public.then_some(policy))
            .map_err(|_| DbError::SchemaNotReady)?;
    db.commit()?;
    Ok(value)
}
