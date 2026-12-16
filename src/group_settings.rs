// 群组设置局部更新（PATCH）与群组托管媒体行锁校验模块。
// 负责解析群组基础信息与标签变更、按 media_id 升序加行锁核验引用的托管图片资产（防止并发删图与死锁），
// 在单个 Oracle 事务内更新群表及标签表并返回最新群组详情。

use crate::{
    auth::{
        session_repository::{row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::query,
    group_detail::{self, GroupDetail, GroupLookup},
    group_membership::{GROUP, MEMBER},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;
use std::{collections::{HashMap, HashSet}, sync::OnceLock};

/// 已通过白名单与类型校验的群组局部更新载荷。
pub struct Patch {
    /// 待更新的 `n_groups` 列名与绑定值列表。
    pub(crate) fields: Vec<(&'static str, DbValue)>,
    /// 可选标签列表：`None` 表示请求未传 `tags` 保持原样，`Some(vec)` 表示整体替换（含空数组清空）。
    pub(crate) tags: Option<Vec<String>>,
}

/// 群组设置更新事务执行结果。
pub enum Outcome {
    /// 更新后重新读取的群组详情（或群组/群主不存在状态）。
    Detail(GroupDetail),
    /// 操作者不是该群组的活跃管理员或群主。
    Forbidden,
    /// 引用的头像或封面托管图片不存在、未就绪或不可公开引用。
    ImageMissing,
}

/// 群组图片引用校验失败时的统一客户端错误提示，供相关写接口复用。
pub(crate) const IMAGE_MISSING_MESSAGE: &str = "群组图片不存在或已删除";

/// 从输入 URL 中提取平台托管对象存储的 `storage_key`；非托管外链返回 `None`。
fn managed_image_key(storage: &StorageUrlPolicy, input: &str) -> Option<String> {
    static PATTERNS: OnceLock<(regex::Regex, regex::Regex)> = OnceLock::new();
    // 懒编译媒体删除契约中的别名路径正则与合法 key 正则。
    let (alias, key_pattern) = PATTERNS.get_or_init(|| {
        let spec = crate::media::delete::reference_contract();
        (
            regex::Regex::new(&spec.alias_pattern).expect("valid media URL alias regex"),
            regex::Regex::new(&spec.key_pattern).expect("valid media key regex"),
        )
    });
    let url = trim(input);
    // 优先匹配平台别名 URL 提取第三捕获组，否则剥离查询串与锚点后交由 StorageUrlPolicy 解析。
    let key = if let Some(alias) = alias.captures(url) {
        alias[3].to_owned()
    } else {
        storage.managed_key(url.split(['?', '#']).next()?).ok().flatten()?
    };
    // 开启媒体预览模式时，提前放行带预览/私有/临时前缀或变体后缀的 key，由下游 `lock_group_media_urls` 统一校验与映射。
    if crate::media::preview::enabled() && (key.starts_with("posts/b13/") || key.starts_with("private/") || key.starts_with("temp/") || key.ends_with(".thumb.jpg") || key.ends_with(".medium.jpg")) {return Some(key)}
    key_pattern.is_match(&key).then_some(key)
}

/// 对 `Patch.fields` 中的 `avatar_url` 与 `cover_url` 执行托管媒体行锁校验，并将结果规范化写回 `PUBLIC_URL`。
pub(crate) fn lock_group_images<T: Transaction>(
    tx: &T,
    fields: &mut [(&'static str, DbValue)],
    storage: &StorageUrlPolicy,
) -> Result<bool, DbError> {
    let indices: Vec<_> = fields.iter().enumerate().filter_map(|(index, (field, value))| {
        if matches!(*field, "avatar_url" | "cover_url") {
            value.as_str().map(|url| (index, url.to_owned()))
        } else {
            None
        }
    }).collect();
    let mut urls: Vec<_> = indices.iter().map(|(_, url)| url.clone()).collect();
    if !lock_group_media_urls(tx, &mut urls, storage)? {
        return Ok(false);
    }
    for ((index, _), url) in indices.into_iter().zip(urls) {
        fields[index].1 = DbValue::String(url);
    }
    Ok(true)
}

/// 在当前事务中对所有属于平台托管存储的 URL 加行锁校验（同时供群发帖附件复用）：
/// 1. 将缩略图/中图变体归一化为原图 `storage_key`，并直接拦截 `temp/` 与 `private/` 路径；
/// 2. 批量查出 `media_id` 后按 `media_id` 升序加 `FOR UPDATE` 行锁防止多图并发死锁；
/// 3. 核验资产已就绪、可公开访问且请求的变体已发布，最后将原槽位替换为数据库规范化 `PUBLIC_URL`。
pub(crate) fn lock_group_media_urls<T: Transaction>(
    tx: &T,
    urls: &mut [String],
    storage: &StorageUrlPolicy,
) -> Result<bool, DbError> {
    let mut targets = Vec::new();
    let mut keys = Vec::new();
    // 步骤 1：解析托管 URL 并提取去重后的原图 key 列表；保留原始 requested key 以便后续校验变体合法性。
    for (index, url) in urls.iter().enumerate() {
        if let Some(requested) = managed_image_key(storage, url) {
            let key=if crate::media::preview::enabled() {
                if requested.starts_with("temp/") || requested.starts_with("private/"){return Ok(false)}
                if requested.starts_with("posts/b13/"){
                    let Some((dir,role))=requested.rsplit_once('/') else{return Ok(false)};
                    if !matches!(role,"thumb.jpg"|"medium.jpg"|"original"){return Ok(false)}
                    format!("{dir}/original")
                }else{requested.strip_suffix(".thumb.jpg").or_else(||requested.strip_suffix(".medium.jpg")).unwrap_or(&requested).to_owned()}
            }else{requested.clone()};
            if !keys.contains(&key) {
                keys.push(key.clone());
            }
            targets.push((index, key, requested));
        }
    }

    // 步骤 2：按双参数查询契约每 2 个 key 一批反查 media_id（奇数末尾时首尾绑定同一 key），校验数量严格一致。
    let spec = crate::media::delete::reference_contract();
    let mut assets = Vec::new();
    for pair in keys.chunks(2) {
        let rows = tx.query(&spec.lookup_group_images, BindMap::from([
            ("first_key".into(), DbValue::String(pair[0].clone())),
            ("second_key".into(), DbValue::String(pair[pair.len() - 1].clone())),
        ]))?;
        for row in rows {
            let id = row_number(&row, "MEDIA_ID");
            let key = row_text(&row, "STORAGE_KEY");
            if !(1..=9_007_199_254_740_991).contains(&id) || key.is_empty() {
                return Err(DbError::SchemaNotReady);
            }
            assets.push((id, key));
        }
    }
    if assets.len() != keys.len() {
        return Ok(false);
    }
    // 固定按 media_id 升序加行锁，消除多附件交叉引用时的死锁风险。
    assets.sort_unstable_by_key(|(id, _)| *id);

    // 步骤 3：逐条锁定媒体资产并校验就绪状态、公开可见性及请求的预览变体是否已实际发布。
    let mut locked_urls = HashMap::new();
    for (id, key) in assets {
        let sql=if crate::media::preview::enabled() {
            "SELECT * FROM n_media_assets WHERE media_id=:media_id AND storage_key=:storage_key AND status='ready' AND storage_key NOT LIKE 'private/%' AND storage_key NOT LIKE 'temp/%' FOR UPDATE"
        }else{&spec.lock_group_image};
        let locked = tx.query(sql, BindMap::from([
            ("media_id".into(), DbValue::I64(id)),
            ("storage_key".into(), DbValue::String(key.clone())),
        ]))?;
        let Some(row) = locked.first() else {
            return Ok(false);
        };
        let url = row_text(row, "PUBLIC_URL");
        if url.is_empty() || (crate::media::preview::enabled() && !crate::media::preview::public_row(row)) {
            return Ok(false);
        }
        for (_,_,requested) in targets.iter().filter(|(_,original,_)| original==&key){
            if requested!=&key {
                let Some((thumb, medium)) = crate::media::preview::published_variants(row) else {
                    return Ok(false);
                };
                if storage.managed_key(&row_text(row, "THUMBNAIL_URL")).ok().flatten().as_ref() != Some(&thumb)
                    || storage.managed_key(&url).ok().flatten().as_ref() != Some(&key)
                    || (requested != &medium && requested != &thumb) {
                    return Ok(false)
                }
            }
        }
        locked_urls.insert(key, url);
    }
    // 步骤 4：将请求中的托管 URL 统一回写为数据库记录的规范 `PUBLIC_URL`。
    for (index, key, _) in targets {
        let Some(url) = locked_urls.get(&key) else {
            return Ok(false);
        };
        urls[index] = url.clone();
    }
    Ok(true)
}

/// 允许通过群组设置 PATCH 接口更新的白名单列名（顺序同时决定测试与 SQL 拼装顺序）。
pub(crate) const COLUMNS: [&str; 8] = [
    "name",
    "description",
    "avatar_url",
    "cover_url",
    "privacy",
    "join_approval",
    "post_permission",
    "category",
];
/// 清空群组现有标签，用于整组标签替换前的先删后插。
const CLEAR_TAGS: &str = "DELETE FROM n_group_tags WHERE group_id=:group_id";
/// 插入单条群组标签并冗余存储小写值供不区分大小写检索。
const INSERT_TAG: &str =
    "INSERT INTO n_group_tags (group_id,tag,tag_lower) VALUES (:group_id,:tag,:tag_lower)";

/// 裁剪首尾空白字符：排除 Unicode U+0085 并额外包含 BOM（U+FEFF），与前端 JS `String.prototype.trim` 语义对齐。
pub(crate) fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

/// 解析并规范化 `tags` 字符串数组：去除首部 `#` 与空白、双边界截断至 ≤ 50 字节、按小写去重且最多保留 8 个。
fn tags(input: &Value) -> Result<Vec<String>, ApiError> {
    let bad = || ApiError::bad_request("tags 参数错误");
    let values = input.as_array().ok_or_else(bad)?;
    if values.iter().any(|v| !v.is_string()) {
        return Err(bad());
    }
    let mut seen = HashSet::new();
    let mut tags = Vec::new();
    for raw in values.iter().filter_map(Value::as_str) {
        let raw = trim(raw);
        let mut tag = trim(raw.strip_prefix('#').unwrap_or(raw)).to_owned();
        // 同时保证原串与小写串均不超过数据库 50 字节列宽（部分 Unicode 字符小写化后字节数可能增加）。
        while tag.len() > 50 || tag.to_lowercase().len() > 50 {
            tag.pop();
        }
        if !tag.is_empty() && seen.insert(tag.to_lowercase()) {
            tags.push(tag);
        }
        if tags.len() == 8 {
            break;
        }
    }
    Ok(tags)
}

/// 解析群组设置局部更新 JSON 对象，按 `COLUMNS` 白名单校验各字段类型/枚举/长度并归一化空值。
pub(crate) fn parse(raw: &[u8]) -> Result<Patch, ApiError> {
    let bad_body = || ApiError::bad_request("请求体必须是 JSON 对象");
    let input: Value = serde_json::from_slice(raw).map_err(|_| bad_body())?;
    let input = input.as_object().ok_or_else(bad_body)?;
    let mut fields = Vec::new();
    for key in COLUMNS {
        let Some(value) = input.get(key) else {
            continue;
        };
        let bad = || ApiError::bad_request(format!("{key} 参数错误"));
        if key == "join_approval" {
            fields.push((
                key,
                DbValue::I64(i64::from(value.as_bool().ok_or_else(bad)?)),
            ));
            continue;
        }
        let nullable = matches!(key, "description" | "avatar_url" | "cover_url" | "category");
        if nullable && value.is_null() {
            fields.push((key, DbValue::Null));
            continue;
        }
        let mut text = value.as_str().ok_or_else(bad)?;
        let valid = match key {
            "name" => !trim(text).is_empty() && text.len() <= 100,
            "description" | "avatar_url" | "cover_url" => text.len() <= 500,
            "privacy" => matches!(text, "public" | "private" | "secret"),
            "post_permission" => matches!(text, "all" | "admin_only" | "moderator_up"),
            "category" => {
                text = trim(text);
                matches!(
                    text,
                    "" | "tech" | "game" | "music" | "art" | "life" | "study" | "work" | "other"
                )
            }
            _ => false,
        };
        if !valid {
            return Err(bad());
        }
        fields.push((
            key,
            if nullable && text.is_empty() {
                DbValue::Null
            } else {
                DbValue::String(text.into())
            },
        ));
    }
    Ok(Patch {
        fields,
        tags: input.get("tags").map(tags).transpose()?,
    })
}

/// 在单个 Oracle 事务内执行群组设置更新：校验管理权限、锁定托管图片、动态更新白名单列与标签，
/// 并在同一事务内读取最新群组详情；仅当回读为 `GroupDetail::Found` 时提交，其余情况回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    group: u64,
    mut patch: Patch,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let group_db = i64::try_from(group).map_err(|_| DbError::SchemaNotReady)?;
    let viewer_db = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        // 锁定群组行并确认处于激活且未删除状态。
        let group_binds = BindMap::from([("group_id".into(), DbValue::I64(group_db))]);
        let groups = query(conn, GROUP, group_binds.clone())?;
        let Some(row) = groups.first() else {
            return Ok(Outcome::Detail(GroupDetail::Missing));
        };
        if row_number(row, "IS_ACTIVE") != 1 || row_number(row, "IS_DELETED") != 0 {
            return Ok(Outcome::Detail(GroupDetail::Missing));
        }
        // 锁定操作者成员记录：仅允许活跃管理员，或与主表 OWNER_ID 一致的活跃群主修改群设置。
        let mut actor_binds = group_binds.clone();
        actor_binds.insert("user_id".into(), DbValue::I64(viewer_db));
        let actors = query(conn, MEMBER, actor_binds)?;
        let Some(actor) = actors.first() else {
            return Ok(Outcome::Forbidden);
        };
        let role = row_text(actor, "ROLE");
        if row_text(actor, "STATUS") != "active"
            || !(role == "admin" || role == "owner" && row_number(row, "OWNER_ID") == viewer_db)
        {
            return Ok(Outcome::Forbidden);
        }

        // 只要存在基础字段或标签变更，均先锁图片资产并更新主表及 `updated_at` 时间戳。
        if !patch.fields.is_empty() || patch.tags.is_some() {
            if !lock_group_images(&tx, &mut patch.fields, storage)? {
                return Ok(Outcome::ImageMissing);
            }
            let mut binds = group_binds.clone();
            let mut clauses = Vec::new();
            for (column, value) in patch.fields {
                clauses.push(format!("{column}=:{column}"));
                binds.insert(column.into(), value);
            }
            clauses.push("updated_at=SYSTIMESTAMP".into());
            write_one(
                &tx,
                &format!(
                    "UPDATE n_groups SET {} WHERE group_id=:group_id",
                    clauses.join(",")
                ),
                binds,
            )?;
        }
        // 若显式传入 `tags`，采用全量清空再重插的方式更新群组标签。
        if let Some(tags) = patch.tags {
            tx.execute(CLEAR_TAGS, group_binds.clone())?;
            insert_tags(&tx, group_db, tags)?;
        }
        Ok(Outcome::Detail(group_detail::execute(
            conn,
            viewer,
            GroupLookup::Id(group),
            storage,
        )?))
    })();
    // 仅在更新后成功回读出群组详情时提交事务，否则回滚撤销所有写入并释放行锁。
    match result {
        Ok(result @ Outcome::Detail(GroupDetail::Found(_))) => match tx.commit() {
            Ok(()) => Ok(result),
            Err(error) => {
                let _ = tx.rollback();
                Err(error)
            }
        },
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// 批量写入群组标签（供建群与改设置复用），同时保存原始大小写与小写检索键。
pub(crate) fn insert_tags(tx: &OracleTx<'_>, group: i64, tags: Vec<String>) -> Result<(), DbError> {
    for tag in tags {
        let binds = BindMap::from([
            ("group_id".into(), DbValue::I64(group)),
            ("tag_lower".into(), DbValue::String(tag.to_lowercase())),
            ("tag".into(), DbValue::String(tag)),
        ]);
        write_one(tx, INSERT_TAG, binds)?;
    }
    Ok(())
}

/// 群组设置局部更新（PATCH）HTTP 路由入口：鉴权、读取 1 MiB 以内 JSON、执行事务更新，
/// 响应强制附带 `Cache-Control: private, no-store`。
pub(crate) async fn patch(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let (viewer, group) =
            crate::posts::bookmark::interaction_identity(&state, &id, &headers).await?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let patch = parse(&bytes)?;
        match state
            .repository
            .patch_group_settings(viewer, group, patch, &state.storage_urls)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            Outcome::Detail(GroupDetail::Found(group)) => {
                Ok(Json(V2Response::ok_with_message(group, "group updated")))
            }
            Outcome::Detail(GroupDetail::Missing) => Err(ApiError::not_found("群组不存在")),
            Outcome::Detail(GroupDetail::OwnerMissing) => Err(ApiError::not_found("用户不存在")),
            Outcome::Forbidden => Err(ApiError::unprocessable("无权修改群组")),
            Outcome::ImageMissing => Err(ApiError::bad_request(IMAGE_MISSING_MESSAGE)),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

// 群组设置解析与标签清洗逻辑单元测试
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_partial_settings_and_preserves_tag_intent() {
        let parsed=parse(r##"{"name":"Cat","join_approval":false,"description":null,"tags":["#猫","Rust"," rust ","#猫"]}"##.as_bytes()).unwrap();
        assert_eq!(
            parsed.fields,
            vec![
                ("name", DbValue::String("Cat".into())),
                ("description", DbValue::Null),
                ("join_approval", DbValue::I64(0))
            ]
        );
        assert_eq!(parsed.tags.unwrap(), vec!["猫", "Rust"]);
        assert!(parse(br#"{ "tags":null }"#).is_err());
        assert!(parse(br#"{ "name":null }"#).is_err());
        assert!(parse(br#"{ "join_approval":1 }"#).is_err());
        assert!(parse(b"{}").unwrap().tags.is_none());
        assert_eq!(parse(br#"{ "tags":[] }"#).unwrap().tags, Some(Vec::new()));
    }
}
