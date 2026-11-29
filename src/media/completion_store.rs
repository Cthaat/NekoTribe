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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Receipt {
    pub parts: Vec<Part>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Part {
    pub part_number: u64,
    pub etag: String,
}
impl Receipt {
    pub fn fingerprint(&self) -> Result<String, ApiError> {
        if self.parts.is_empty() || self.parts.len() > 63 {
            return Err(bad());
        }
        let mut pairs = Vec::new();
        for (i, p) in self.parts.iter().enumerate() {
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
        Ok(hex::encode(Sha256::digest(
            serde_json::to_vec(&pairs).map_err(|_| bad())?,
        )))
    }
}

pub(crate) enum Claim {
    Proceed(Session),
    Replay(Value),
    Denied(ApiError),
}
#[derive(Clone)]
pub(crate) struct Session {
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
    pub epoch: i64,
    pub fingerprint: String,
}
fn binds(owner: i64, id: &str) -> BindMap {
    BindMap::from([
        ("owner".into(), DbValue::I64(owner)),
        ("id".into(), DbValue::String(id.into())),
    ])
}

const SESSION:&str="SELECT s.*,CASE WHEN s.expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END expired,
CASE WHEN s.lease_until>SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END busy FROM n_media_upload_sessions s WHERE owner_id=:owner AND upload_id=:id FOR UPDATE";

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
    if scope != "public" {
        crate::auth::readiness::check_private_scope(db)?;
    }
    if state == "complete" {
        let value = asset(db, row, policy)?;
        return Ok(match value {
            None => Claim::Denied(missing()),
            Some(_) if row_text(row, "RECEIPT_SHA256") != fp => Claim::Denied(conflict()),
            Some(v) => Claim::Replay(v),
        });
    }
    if matches!(state.as_str(), "rejected" | "expired")
        || (state == "open" && row_number(row, "EXPIRED") == 1)
    {
        return Ok(Claim::Denied(missing()));
    }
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
    if count != size.div_ceil(PART) {
        return Ok(Claim::Denied(bad()));
    }
    let media = row_number(row, "MEDIA_ID");
    let ns = Namespace::new(owner, media, id, &scope, row_text(row, "STORE_ID"))
        .map_err(|_| DbError::SchemaNotReady)?;
    if binding().ok().as_ref() != Some(&ns.store) || ns.stage != row_text(row, "STAGING_KEY") {
        return Ok(Claim::Denied(down()));
    }
    let old = row_number(row, "LEASE_EPOCH");
    let epoch = old.checked_add(1).ok_or(DbError::SchemaNotReady)?;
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

pub(crate) fn transition(db: &oracle::Connection, s: &Session, state: &str) -> Result<(), DbError> {
    if state == "open" && s.recovering {
        return Err(DbError::SchemaNotReady);
    }
    let n=db.execute("UPDATE n_media_upload_sessions SET state=:1, lease_until=NULL,receipt_sha256=CASE WHEN :2='open' THEN NULL ELSE receipt_sha256 END WHERE upload_id=:3 AND owner_id=:4 AND state='verifying' AND lease_epoch=:5 AND receipt_sha256=:6 AND lease_until>SYS_EXTRACT_UTC(SYSTIMESTAMP)",&[&state,&state,&s.id,&s.owner,&s.epoch,&s.fingerprint])?.row_count()?;
    if n != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}
impl Session {
    pub fn upload(
        &self,
        mime: String,
        kind: String,
        policy: &StorageUrlPolicy,
    ) -> Result<MediaUpload, ApiError> {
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
