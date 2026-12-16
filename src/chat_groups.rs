// 已加入聊天群组的分页列表模块。
// 核心流程：查询当前登录用户以 `active`/`muted` 身份加入且处于活跃状态的群组，
// 按成员规模与创建时间稳定排序分页，并聚合各群组下的可见频道数、未读消息总数及当前成员角色信息。
// 上游由路由 `list` 经 `SessionRepository::list_chat_groups` 调用，下游依赖 `Visibility::query` 兼容话题子消息可见性。

use crate::{
    auth::{
        session_list::{session_pagination, SessionPage},
        session_repository::{nullable_text, profile_date, row_number, row_text},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        value::DbValue,
    },
    chat_visibility::Visibility,
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 有效群组成员关系 SQL 片段：要求成员状态为 `active`/`muted` 且目标群组活跃未删除。
const MEMBERSHIP: &str = " FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id
WHERE gm.user_id=:user_id AND gm.status IN ('active','muted') AND g.is_active=1 AND g.is_deleted=0";

/// 频道可见性过滤 SQL 片段：仅统计未删除的公开频道，或当前成员具备管理角色时包含私密频道。
const VISIBLE: &str = "c.group_id=r.group_id AND c.is_deleted=0
AND (c.is_private=0 OR r.role IN ('owner','admin','moderator'))";

/// 分页查询当前用户参与的聊天群组列表，返回 `(当前页群组 JSON 列表, 群组总数)`。
/// 单条 SQL 同时产出总数 `total` 与窗口切片 `[start_row, end_row]`，并经 `Visibility::query` 应用话题消息过滤。
pub(crate) fn execute(
    connection: &oracle::Connection,
    viewer: u64,
    page: SessionPage,
) -> Result<(Vec<Value>, u64), DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let mut binds = BindMap::from([("user_id".into(), DbValue::I64(viewer))]);
    // 通过 `ranked` CTE 排序编号后与总行数表 `t` 做 LEFT JOIN，保证即使请求页超出范围也能返回准确的 `total`；
    // 未读子查询保留 `/* child:m */` 标记供 `Visibility::query` 注入话题子消息可见性谓词。
    let sql = format!("WITH ranked AS (
        SELECT g.group_id,g.name,g.avatar_url,g.member_count,gm.role,gm.status,gm.joined_at,
        ROW_NUMBER() OVER (ORDER BY g.member_count DESC,g.created_at DESC,g.group_id DESC) AS rn
        {MEMBERSHIP})
        SELECT r.*, CASE WHEN r.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage,
        (SELECT COUNT(*) FROM n_chat_channels c WHERE {VISIBLE}) AS channel_count,
        (SELECT COUNT(*) FROM n_chat_messages m JOIN n_chat_channels c ON c.channel_id=m.channel_id
         LEFT JOIN n_chat_channel_reads cr ON cr.channel_id=c.channel_id AND cr.user_id=:user_id
         WHERE {VISIBLE} AND m.is_deleted=0/* child:m */ AND m.message_id>NVL(cr.last_read_message_id,0)) AS unread_count,
        t.total FROM (SELECT COUNT(*) AS total FROM ranked) t
        LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row ORDER BY r.rn");
    binds.extend([
        ("start_row".into(), DbValue::F64(page.start)),
        ("end_row".into(), DbValue::F64(page.end)),
    ]);
    let rows = Visibility::load(connection)?.query(connection, &sql, binds, viewer, None)?;
    let total = rows
        .first()
        .and_then(|row| row.get("TOTAL"))
        .and_then(DbValue::as_i64)
        .and_then(|n| u64::try_from(n).ok())
        .ok_or(DbError::SchemaNotReady)?;
    // 过滤掉 `LEFT JOIN` 在空页或无群组时产生的空占位行（`GROUP_ID <= 0`）。
    let items = rows.iter().filter(|row| row_number(row, "GROUP_ID") > 0).map(|row| json!({
        "group_id":row_number(row,"GROUP_ID"),"name":row_text(row,"NAME"),"avatar_url":nullable_text(row,"AVATAR_URL"),
        "member_count":row_number(row,"MEMBER_COUNT"),"channel_count":row_number(row,"CHANNEL_COUNT"),
        "unread_count":row_number(row,"UNREAD_COUNT"),
        "membership":{"is_member":true,"role":row_text(row,"ROLE"),"status":row_text(row,"STATUS"),
            "joined_at":nullable_text(row,"JOINED_AT").map(|value| profile_date(&value)),
            "can_manage":row_number(row,"CAN_MANAGE")==1}
    })).collect();
    Ok((items, total))
}

/// 分页获取当前用户已加入聊天群组列表的 Axum 路由处理器；响应禁止缓存。
pub(crate) async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let page = session_pagination(uri.query().unwrap_or_default());
        let (data, total) = state.repository.list_chat_groups(viewer, page).await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        Ok::<_, ApiError>(Json(json!({"code":200,"message":"success","data":data,
            "meta":{"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64}})))
    }.await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
