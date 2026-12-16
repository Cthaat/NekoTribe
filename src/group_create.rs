// 群组创建模块：负责创建群组的入参校验、唯一 `slug` 生成、媒体资产加锁以及群组/群主成员/标签/审计日志的原子落库。
// 核心流程：复用 `group_settings::parse` 校验字段并强制要求非空群名 -> 事务内先锁定头像/封面资产 -> 分配序列 ID 与默认值
// -> 写入 `n_groups`、`n_group_members`（owner）、`n_group_tags` 与 `create_group` 审计记录 -> 回读标准群详情并提交。
// 关键不变量：创建者自动成为活跃群主；头像/封面资产缺失时返回 `None` 并回滚整个建群事务。

use crate::{
    auth::{sessions::NativeState, storage_urls::StorageUrlPolicy},
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_send::next_id,
    group_detail::{self, GroupDetail, GroupLookup},
    group_settings::{self, Patch, COLUMNS},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;

/// 插入群组基础配置记录到 `n_groups`。
const INSERT_GROUP: &str = "INSERT INTO n_groups
(group_id,name,slug,description,avatar_url,cover_url,category,owner_id,privacy,join_approval,post_permission)
VALUES (:group_id,:name,:slug,:description,:avatar_url,:cover_url,:category,:owner_id,:privacy,:join_approval,:post_permission)";
/// 将创建者直接写入 `n_group_members`，角色固定为 `owner` 且状态为 `active`。
const INSERT_OWNER: &str = "INSERT INTO n_group_members (group_id,user_id,role,status)
VALUES (:group_id,:owner_id,'owner','active')";
/// 为新建群组记录初始 `create_group` 审计日志。
const AUDIT: &str = "INSERT INTO n_group_audit_logs (group_id,actor_id,action)
VALUES (:group_id,:owner_id,'create_group')";

/// 由群名称与群组 ID 派生 URL 友好的唯一 `slug`：仅保留小写 ASCII 字母、数字与基本汉字，
/// 其余分隔字符折叠为单个 `-`，整体 UTF-8 字节长度上限为 100；若有效前缀为空则以 `"group"` 兜底并追加 `-{id}`。
fn slug(name: &str, id: i64) -> String {
    let suffix = format!("-{id}");
    let mut base = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || ('\u{4e00}'..='\u{9fa5}').contains(&c) {
            // 按 UTF-8 字节预算提前截断，确保最终拼接 `-{id}` 后不超过表字段 100 字节上限且不破坏多字节字符边界。
            if base.len() + suffix.len() + c.len_utf8() > 100 {
                break;
            }
            base.push(c);
        } else if !base.is_empty() && !base.ends_with('-') {
            base.push('-');
        }
    }
    let base = base.trim_end_matches('-');
    format!("{}{suffix}", if base.is_empty() { "group" } else { base })
}

/// 复用群设置解析器校验创建请求体，额外强制校验必填 `name` 字段并裁剪首尾空白。
fn parse(raw: &[u8]) -> Result<Patch, ApiError> {
    let mut input = group_settings::parse(raw)?;
    let Some((_, DbValue::String(name))) = input.fields.iter_mut().find(|(key, _)| *key == "name")
    else {
        return Err(ApiError::bad_request("name 参数错误"));
    };
    *name = group_settings::trim(name).to_owned();
    Ok(input)
}

/// 在单个 Oracle 事务内完成群组创建全流程；若头像或封面媒体资产不可用则返回 `Ok(None)` 并回滚事务。
pub(crate) fn execute(
    conn: &oracle::Connection,
    actor: u64,
    mut input: Patch,
    storage: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    let owner = i64::try_from(actor).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        // 先锁定并校验待绑定的头像/封面资产，避免申请序列或写主表后才发现附件缺失。
        if !group_settings::lock_group_images(&tx, &mut input.fields, storage)? {
            return Ok(None);
        }
        let id = next_id(conn, "SELECT seq_group_id.NEXTVAL AS id FROM dual")?;
        if !(1..=9_007_199_254_740_991).contains(&id) {
            return Err(DbError::SchemaNotReady);
        }
        let identity = BindMap::from([
            ("group_id".into(), DbValue::I64(id)),
            ("owner_id".into(), DbValue::I64(owner)),
        ]);
        let mut binds = identity.clone();
        binds.extend(input.fields.into_iter().map(|(k, v)| (k.into(), v)));
        // 为未显式指定的策略列补齐建群默认值（公开群、无需审批、全员可发帖）。
        for (key, default) in [
            ("privacy", DbValue::String("public".into())),
            ("join_approval", DbValue::I64(0)),
            ("post_permission", DbValue::String("all".into())),
        ] {
            binds.entry(key.into()).or_insert(default);
        }
        // 其余未传可选列统一补 `Null`，确保 `INSERT_GROUP` 的全部命名绑定参数完整。
        for key in COLUMNS {
            binds.entry(key.into()).or_insert(DbValue::Null);
        }
        let Some(DbValue::String(name)) = binds.get("name") else {
            return Err(DbError::SchemaNotReady);
        };
        binds.insert("slug".into(), DbValue::String(slug(name, id)));
        write_one(&tx, INSERT_GROUP, binds)?;
        write_one(&tx, INSERT_OWNER, identity.clone())?;
        group_settings::insert_tags(&tx, id, input.tags.unwrap_or_default())?;
        write_one(&tx, AUDIT, identity)?;
        // 在同一连接事务视图内回读完整群详情（含群主资料、标签与成员态），确认落库完整后再提交。
        let GroupDetail::Found(detail) =
            group_detail::execute(conn, actor, GroupLookup::Id(id as u64), storage)?
        else {
            return Err(DbError::SchemaNotReady);
        };
        tx.commit()?;
        Ok(Some(detail))
    })();
    if !matches!(&result, Ok(Some(_))) {
        tx.rollback()?;
    }
    result
}

/// HTTP 路由入口：鉴权并解析建群请求体，创建成功后返回标准群详情并禁止客户端或代理缓存。
pub(crate) async fn create(
    State(state): State<NativeState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let actor = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let group = state
            .repository
            .create_group(actor, parse(&bytes)?, &state.storage_urls)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
            .ok_or_else(|| ApiError::bad_request(group_settings::IMAGE_MISSING_MESSAGE))?;
        Ok::<_, ApiError>(Json(V2Response::ok_with_message(group, "group created")))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
