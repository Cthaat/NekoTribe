// 直传媒体（B13 分片直传）的对账校验、删除联动清理与后台垃圾回收模块。
// 上游：媒体访问与删除链路调用 `direct_key`、`published`、`after_delete`；服务启动时挂载 `sweep` 后台循环。
// 下游：通过 `direct_upload::Namespace` 校验键归属，调用 `S3Storage` 签名接口清理对象，并查询/更新 Oracle 会话表。
// 关键不变量：删除已发布的 S3 对象前必须先 HEAD 校验 B13 自定义元数据与 ETag，并携带 If-Match 防并发误删。

use super::direct_upload::{binding, Namespace};
use crate::{
    auth::session_repository::{row_number, row_text},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
    storage::s3::S3Storage,
};
use reqwest::Method;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io, time::Duration};
/// 判断给定存储键是否属于 B13 直传命名空间（公开帖子、私密聊天或私密帖子前缀）。
pub(crate) fn direct_key(key: &str) -> bool {
    ["posts/b13/", "private/chat/b13/", "private/post/b13/"]
        .iter()
        .any(|p| key.starts_with(p))
}
/// 从上传会话数据库行重建直传 `Namespace`，并核验暂存键与当前实例绑定的存储配置一致。
/// 若字段非法、暂存键不匹配或存储绑定漂移，返回 `DbError::SchemaNotReady` 拒绝继续对账。
pub(super) fn namespace(row: &DbRow) -> Result<Namespace, DbError> {
    let ns = Namespace::new(
        row_number(row, "OWNER_ID"),
        row_number(row, "MEDIA_ID"),
        &row_text(row, "UPLOAD_ID"),
        &row_text(row, "ACCESS_SCOPE"),
        row_text(row, "STORE_ID"),
    )
    .map_err(|_| DbError::SchemaNotReady)?;
    // 防止跨环境或被篡改的会话记录误操作非当前绑定的对象存储桶
    if ns.stage != row_text(row, "STAGING_KEY") || binding().ok().as_ref() != Some(&ns.store) {
        return Err(DbError::SchemaNotReady);
    }
    Ok(ns)
}
/// 查询已完成状态的上传会话，并左连接对应的存活媒体资产行。
const ASSET:&str="SELECT s.*,a.media_id live_id,a.storage_key asset_key,a.status asset_status FROM n_media_upload_sessions s LEFT JOIN n_media_assets a ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id WHERE s.upload_id=:id AND s.state='complete'";

/// 校验直传存储键（原图或公开预览派生图）在数据库中的发布状态。
/// 当 `deleting` 为 `true` 时，返回关联主资产是否已删除（`LIVE_ID == 0`），用于授权后续对象清理；
/// 当 `deleting` 为 `false` 时，严格核验资产状态为 `ready`、访问范围与存储键一致，或匹配公开原图的合法派生变体键。
pub(crate) async fn published(
    pool: &OraclePool,
    key: &str,
    deleting: bool,
) -> Result<bool, DbError> {
    let key = key.to_owned();
    pool.run_blocking(move |db| {
        // 直传键路径倒数第二段为 upload_id，缺失则直接判定未发布
        let Some(id) = key.split('/').rev().nth(1) else {
            return Ok(false);
        };
        let rows = query(
            db,
            ASSET,
            BindMap::from([("id".into(), DbValue::String(id.into()))]),
        )?;
        let Some(row) = rows.first() else {
            return Ok(false);
        };
        // 重建命名空间并校验目标 key 属于该会话允许访问的对象集合
        let ns = namespace(row)?;
        ns.check(&key).map_err(|_| DbError::SchemaNotReady)?;
        // 删除校验分支：仅当主资产记录已不存在时允许清理底层对象
        if deleting {
            return Ok(row_number(row, "LIVE_ID") == 0);
        }
        if row_text(row, "ASSET_KEY") != ns.original || row_text(row, "ASSET_STATUS") != "ready" {
            return Ok(false);
        }
        // 二次读取完整资产行以校验 access_scope（兼容旧表无此列时按公开态处理）及预览变体白名单
        let asset = query(db, "SELECT * FROM n_media_assets WHERE media_id=:id AND owner_user_id=:owner AND status='ready'", BindMap::from([
            ("id".into(), DbValue::I64(row_number(row, "LIVE_ID"))), ("owner".into(), DbValue::I64(row_number(row, "OWNER_ID")))
        ]))?;
        Ok(asset.first().is_some_and(|a| {
            let scope_matches = if a.contains_key("ACCESS_SCOPE") {
                row_text(a, "ACCESS_SCOPE") == row_text(row, "ACCESS_SCOPE")
            } else { ns.public };
            scope_matches && row_text(a, "STORAGE_KEY") == ns.original && (key == ns.original || ns.public
                && super::preview::published_variants(a).is_some_and(|(thumb, medium)| key == thumb || key == medium))
        }))
    })
    .await
}
/// 构造统一的对账不可用错误，避免向调用方泄露底层存储细节。
fn unavailable() -> io::Error {
    io::Error::other("media reconciliation unavailable")
}

/// 清理指定上传会话对应的 S3 分片、暂存对象及已发布正式对象（含公开预览派生图）。
/// 对已完成会话的正式对象执行两阶段防误删校验：先 HEAD 核对 B13 元数据与摘要，再用 ETag 执行 If-Match 条件删除。
async fn clean(s3: &S3Storage, row: &DbRow, ns: &Namespace) -> io::Result<()> {
    // 1. 中止未完结的 S3 Multipart Upload（404 视为幂等成功）
    let provider = row_text(row, "PROVIDER_UPLOAD_ID");
    let abort = s3
        .control(ns, Method::DELETE, &[("uploadId", provider)], None)
        .await?;
    if !abort.status().is_success() && abort.status() != 404 {
        return Err(unavailable());
    }
    // 2. 删除暂存区对象（staging key）
    let staged = s3.control(ns, Method::DELETE, &[], None).await?;
    if !staged.status().is_success() && staged.status() != 404 {
        return Err(unavailable());
    }
    // 未进入 complete 状态的会话不会写入正式对象路径，清理至此即可结束
    if row_text(row, "STATE") != "complete" {
        return Ok(());
    }
    // 3. 收集待删除的正式对象列表：原图必删，公开媒体追加 thumb/medium 预览变体
    let mut keys = vec![(ns.original.clone(), "original")];
    if ns.public {
        let (t, m) = super::preview::variant_keys(&ns.original);
        keys.extend([(t, "thumb"), (m, "medium")]);
    }
    for (key, role) in keys {
        let request = |method, headers| {
            s3.signed_object(
                ns,
                method,
                &key,
                &[],
                headers,
                hex::encode(Sha256::digest([])),
                None,
            )
        };
        // 先发起 HEAD 检查对象是否存在及其元数据归属，404 说明已被清理可跳过
        let head = request(Method::HEAD, BTreeMap::new()).await?;
        if head.status() == 404 {
            continue;
        }
        if !head.status().is_success() {
            return Err(unavailable());
        }
        // 严格核验对象自定义头中的角色、upload_id 与源内容 SHA256，防止覆盖写后的错删
        for (name, expected) in [
            ("x-amz-meta-b13-role", role.to_owned()),
            ("x-amz-meta-b13-upload-id", row_text(row, "UPLOAD_ID")),
            (
                "x-amz-meta-b13-source-sha256",
                row_text(row, "EXPECTED_SHA256"),
            ),
        ] {
            if head.headers().get(name).and_then(|v| v.to_str().ok()) != Some(expected.as_str()) {
                return Err(unavailable());
            }
        }
        // 核验对象自身 SHA256 格式（64 位小写十六进制）：原图需等于预期源摘要，派生图需声明 jpeg-v1 转换版本
        let header = |name: &str| head.headers().get(name).and_then(|v| v.to_str().ok());
        let digest = header("x-amz-meta-b13-object-sha256").ok_or_else(unavailable)?;
        if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            || (role == "original" && digest != row_text(row, "EXPECTED_SHA256"))
            || (role != "original" && header("x-amz-meta-b13-transform") != Some("jpeg-v1")) {
            return Err(unavailable());
        }
        // 使用带引号的非空 ETag 构造 If-Match 条件删除，避免 TOCTOU 竞态误删新对象
        let etag = header("etag").filter(|v| v.starts_with('"') && v.ends_with('"') && v.len() > 2).ok_or_else(unavailable)?;
        let deleted = request(Method::DELETE, BTreeMap::from([("if-match".into(), etag.into())])).await?;
        if !deleted.status().is_success() && deleted.status() != 404 {
            return Err(unavailable());
        }
    }
    Ok(())
}

/// 资产记录删除后的同步清理入口：按原图键反查已完成会话并确认主资产已消失，随后清理 S3 对象。
pub(crate) async fn after_delete(pool: &OraclePool, s3: &S3Storage, key: &str) -> io::Result<()> {
    let id = key
        .split('/')
        .rev()
        .nth(1)
        .ok_or_else(unavailable)?
        .to_owned();
    let row = pool
        .run_blocking(move |db| {
            query(
                db,
                ASSET,
                BindMap::from([("id".into(), DbValue::String(id))]),
            )
        })
        .await
        .map_err(|_| unavailable())?;
    let row = row.first().ok_or_else(unavailable)?;
    let ns = namespace(row).map_err(|_| unavailable())?;
    // 仅允许按原图键触发清理，且主资产表必须已无对应存活记录
    if ns.original != key || row_number(row, "LIVE_ID") != 0 {
        return Err(unavailable());
    }
    clean(s3, row, &ns).await
}

/// 游标分页查询待对账清理的上传会话（每批最多 16 条）：
/// 包含已过期/被拒绝会话、已超时但仍为 `open` 的会话，以及已无存活主资产的孤儿 `complete` 会话。
const PAGE:&str="SELECT s.* FROM n_media_upload_sessions s WHERE upload_id>:after_id AND (state IN ('expired','rejected') OR (state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)) OR (state='complete' AND NOT EXISTS(SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id))) ORDER BY upload_id FETCH FIRST 16 ROWS ONLY";

/// 处理单页待清理会话：先抢占过期的 `open` 会话状态，再清理 S3 对象，最后删除超期超过 1 天的历史会话行。
/// 返回本页最后一条 `upload_id` 供下一轮继续游标推进。
async fn page(pool: &OraclePool, s3: &S3Storage, after: String) -> Result<Option<String>, DbError> {
    let rows = pool
        .run_blocking(move |db| {
            crate::auth::readiness::check_multipart(db)?;
            query(
                db,
                PAGE,
                BindMap::from([("after_id".into(), DbValue::String(after))]),
            )
        })
        .await?;
    let next = rows.last().map(|r| row_text(r, "UPLOAD_ID"));
    for row in rows {
        let Ok(ns) = namespace(&row) else { continue };
        let id = row_text(&row, "UPLOAD_ID");
        // 对于超期的 open 会话，先通过条件 UPDATE 原子切换为 expired，避免与并发完成上传冲突
        if row_text(&row, "STATE") == "open" {
            let candidate = id.clone();
            let claimed=pool.run_blocking(move|db|{
                let n=db.execute("UPDATE n_media_upload_sessions SET state='expired' WHERE upload_id=:1 AND state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)",&[&candidate])?.row_count()?;
                db.commit()?;Ok(n==1)
            }).await?;
            if !claimed {
                continue;
            }
        }
        // S3 清理失败时保留会话记录，等待下轮扫盘重试
        if clean(s3, &row, &ns).await.is_err() {
            continue;
        }
        // 仅在过期满 1 天后才物理删除会话记录，保留缓冲窗口供排障与幂等校验
        pool.run_blocking(move|db|{
            db.execute("DELETE FROM n_media_upload_sessions s WHERE upload_id=:1 AND expires_at+INTERVAL '1' DAY<=SYS_EXTRACT_UTC(SYSTIMESTAMP) AND (state IN ('rejected','expired') OR (state='complete' AND NOT EXISTS(SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id)))",&[&id])?;
            db.commit()?;Ok(())
        }).await?;
    }
    Ok(next)
}
/// 后台媒体对账与清理守护任务：每 60 秒按 `upload_id` 游标分页推进扫描，扫完或遇错后从 `"!"` 重新开始。
pub(crate) async fn sweep(pool: OraclePool, s3: S3Storage) {
    // ASCII '!' 小于数字与字母，作为初始游标下界可覆盖所有合法 upload_id
    let mut after = "!".to_owned();
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        after = page(&pool, &s3, after)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "!".into());
    }
}
