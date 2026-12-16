// 群组详情查询与装配模块：支持按数字 `group_id` 或唯一 `slug` 读取未删除群组详情，
// 并向外提供跨模块复用的视图 SQL 片段（`GROUP_COLUMNS`/`GROUP_FROM`）与详情水合函数 `hydrate`。
// 上下游关系：上游供群详情路由（`by_id`/`by_slug`）及建群、改群、群列表复用；下游依赖 `v_group_details`、`PUBLIC_PROFILE_SQL` 与 `StorageUrlPolicy`。
// 关键不变量：忽略已软删除群组；群主公开资料缺失时返回 `OwnerMissing`；非成员访问时 `membership.is_member` 为 `false`。

use crate::{
    auth::{
        session_repository::{
            nullable_text, profile_date, public_profile_json, row_number, row_text,
            PUBLIC_PROFILE_SQL,
        },
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 群组详情定位键：支持按主键 ID 或唯一 `slug` 检索。
pub enum GroupLookup {
    Id(u64),
    Slug(String),
}

/// 群组详情查询结果，区分完整详情、群组不存在以及群主账号缺失三种状态。
pub enum GroupDetail {
    Found(Value),
    Missing,
    OwnerMissing,
}

/// 跨模块复用的群详情基础投影列，包含群组元信息及当前查看者的成员角色/状态/加入时间。
pub(crate) const GROUP_COLUMNS: &str = "SELECT g.group_id,g.group_name,g.slug,g.description,g.group_avatar_url,g.cover_url,g.category,g.owner_id,
g.privacy,g.privacy_desc,g.join_approval,g.post_permission,g.member_count,g.post_count,g.is_active,
g.created_at,g.updated_at,m.user_id AS member_id,m.role AS member_role,m.status AS member_status,m.joined_at";
/// 群详情主视图与当前查看者成员记录的左连接子句（非成员时成员列为 NULL）。
pub(crate) const GROUP_FROM: &str = "FROM v_group_details g LEFT JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:viewer_id";
/// 按创建时间与小写标签名有序查询群组关联标签。
const TAGS: &str =
    "SELECT tag FROM n_group_tags WHERE group_id=:group_id ORDER BY created_at ASC,tag_lower ASC";

/// 按 ID 或 `slug` 查询未删除群组主行，命中后委托 `hydrate` 补全标签、群主公开资料与标准化存储地址。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    key: GroupLookup,
    storage: &StorageUrlPolicy,
) -> Result<GroupDetail, DbError> {
    let viewer = DbValue::I64(i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?);
    // 根据定位键类型选择受控白名单谓词，避免动态拼接用户输入到 SQL 语句中。
    let (predicate, name, value) = match key {
        GroupLookup::Id(id) => (
            "g.group_id=:group_id",
            "group_id",
            DbValue::I64(i64::try_from(id).map_err(|_| DbError::SchemaNotReady)?),
        ),
        GroupLookup::Slug(slug) => ("g.slug=:slug", "slug", DbValue::String(slug)),
    };
    let rows = query(
        conn,
        &format!("{GROUP_COLUMNS} {GROUP_FROM} WHERE g.is_deleted=0 AND {predicate}"),
        BindMap::from([("viewer_id".into(), viewer.clone()), (name.into(), value)]),
    )?;
    let Some(row) = rows.first() else {
        return Ok(GroupDetail::Missing);
    };
    hydrate(conn, viewer, row, storage)
}

/// 将单条群详情查询行装配为前端接口协议 JSON：补充标签列表与群主公开资料，规范化图片 URL 与时间格式并组装 `membership`。
pub(crate) fn hydrate(
    conn: &oracle::Connection,
    viewer: DbValue,
    row: &DbRow,
    storage: &StorageUrlPolicy,
) -> Result<GroupDetail, DbError> {
    let id = row_number(row, "GROUP_ID");
    let tags = query(
        conn,
        TAGS,
        BindMap::from([("group_id".into(), DbValue::I64(id))]),
    )?
    .iter()
    .map(|row| row_text(row, "TAG"))
    .collect::<Vec<_>>();
    // 按当前查看者视角查询群主公开资料（含关注/拉黑关系），若群主记录丢失则拒绝返回残缺群详情。
    let owner = query(
        conn,
        PUBLIC_PROFILE_SQL,
        BindMap::from([
            ("viewer_id".into(), viewer),
            ("user_id".into(), DbValue::I64(row_number(row, "OWNER_ID"))),
        ]),
    )?;
    let Some(owner) = owner.first() else {
        return Ok(GroupDetail::OwnerMissing);
    };
    let normalize = |value: &str| {
        storage
            .normalize_avatar(value)
            .map_err(|_| DbError::SchemaNotReady)
    };
    let mut owner = public_profile_json(owner);
    owner["avatar_url"] = normalize(owner["avatar_url"].as_str().unwrap_or_default())?.into();
    // 群头像/封面为空字符串时按 `None`（JSON null）处理，非空时按存储策略标准化访问地址。
    let asset = |key| {
        nullable_text(row, key)
            .filter(|x| !x.is_empty())
            .map(|x| normalize(&x))
            .transpose()
    };
    let date = |key| nullable_text(row, key).map(|value| profile_date(&value));
    Ok(GroupDetail::Found(json!({
        "group_id":id,"name":row_text(row,"GROUP_NAME"),"slug":row_text(row,"SLUG"),
        "description":row_text(row,"DESCRIPTION"),"avatar_url":asset("GROUP_AVATAR_URL")?,
        "cover_url":asset("COVER_URL")?,"category":nullable_text(row,"CATEGORY"),"tags":tags,"owner":owner,
        "privacy":row_text(row,"PRIVACY"),"privacy_desc":row_text(row,"PRIVACY_DESC"),
        "join_approval":row_number(row,"JOIN_APPROVAL")==1,"post_permission":row_text(row,"POST_PERMISSION"),
        "member_count":row_number(row,"MEMBER_COUNT"),"post_count":row_number(row,"POST_COUNT"),"is_active":row_number(row,"IS_ACTIVE"),
        "membership":{"is_member":row.get("MEMBER_ID").and_then(DbValue::as_i64).is_some(),
            "role":nullable_text(row,"MEMBER_ROLE"),"status":nullable_text(row,"MEMBER_STATUS"),"joined_at":date("JOINED_AT")},
        "created_at":date("CREATED_AT").unwrap_or_default(),"updated_at":date("UPDATED_AT").unwrap_or_default()
    })))
}

/// 群组详情公共路由处理：按 `by_slug` 区分路径参数校验方式，查询仓储并将缺失分支映射为 404，统一附加禁止缓存头。
async fn route(state: NativeState, raw: String, headers: HeaderMap, by_slug: bool) -> Response {
    let result = async {
        let (viewer, key) = if by_slug {
            let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
            if raw.is_empty() {
                return Err(ApiError::bad_request("slug 参数错误"));
            }
            (viewer, GroupLookup::Slug(raw))
        } else {
            let (viewer, id) =
                crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
            (viewer, GroupLookup::Id(id))
        };
        let group = state
            .repository
            .group_detail(viewer, key, &state.storage_urls)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        match group {
            GroupDetail::Found(value) => Ok(Json(V2Response::ok(value))),
            GroupDetail::Missing => Err(ApiError::not_found("群组不存在")),
            GroupDetail::OwnerMissing => Err(ApiError::not_found("用户不存在")),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// HTTP 路由入口：按数字 `group_id` 查询群组详情。
pub(crate) async fn by_id(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    route(state, raw, headers, false).await
}

/// HTTP 路由入口：按唯一 `slug` 查询群组详情。
pub(crate) async fn by_slug(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    route(state, raw, headers, true).await
}
