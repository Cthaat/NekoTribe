// 群组聊天频道列表查询与默认频道懒初始化模块。
// 核心流程：校验调用者群成员身份后，若群组尚无频道则在群组排他锁保护下执行双重检查并幂等创建
// 「公告板」与「综合讨论」默认频道；再通过 `Visibility` 过滤话题可见性并返回含未读数与最新消息预览的列表。
// 同时导出 `MEMBERSHIP`、`LOCK`、`SELECT` 与 `channel_json` 供频道写操作、状态变更等模块共用。

use crate::{
    auth::{
        session_repository::{nullable_text, profile_date, row_number, row_text},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    chat_visibility::Visibility,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 群组成员有效性校验与管理权限判定 SQL（供本模块及频道写操作复用）。
pub(crate) const MEMBERSHIP: &str =
    "SELECT CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage
FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id
WHERE gm.user_id=:user_id AND gm.group_id=:group_id AND gm.status IN ('active','muted')
AND g.is_active=1 AND g.is_deleted=0";

/// 统计群组内未删除频道总数的 SQL，用于触发与复核默认频道懒初始化。
const COUNT: &str =
    "SELECT COUNT(*) AS total FROM n_chat_channels WHERE group_id=:group_id AND is_deleted=0";

/// 群组级悲观行锁 SQL：所有频道/消息写事务统一先锁群组根行以保证锁序一致并避免并发竞态。
pub(crate) const LOCK: &str = "SELECT owner_id FROM n_groups WHERE group_id=:group_id AND is_active=1 AND is_deleted=0 FOR UPDATE";

/// 懒初始化默认频道使用的插入 SQL。
const INSERT: &str = "INSERT INTO n_chat_channels
(channel_id,group_id,name,channel_type,category,position,created_by)
VALUES (seq_chat_channel_id.NEXTVAL,:group_id,:name,:channel_type,:category,:position,:created_by)";

/// 频道列表核心查询 SQL：按角色过滤私密频道，联表计算静音状态、管理权限、单频道未读数及最新消息预览；
/// 内含 `/* child:m */`、`/* latest */`、`/* child:lm */` 锚点供 `Visibility::query` 在话题模式下重写可见性条件。
pub(crate) const SELECT: &str = "SELECT c.channel_id,c.group_id,c.name,c.channel_type,c.category,c.position,
c.is_private,c.created_at,c.updated_at,CASE WHEN cm.user_id IS NULL THEN 0 ELSE 1 END AS is_muted_by_me,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage,
(SELECT COUNT(*) FROM n_chat_messages m
 LEFT JOIN n_chat_channel_reads r ON r.channel_id=c.channel_id AND r.user_id=:user_id
 WHERE m.channel_id=c.channel_id AND m.is_deleted=0/* child:m */ AND m.message_id>NVL(r.last_read_message_id,0)) AS unread_count,
lm.message_id AS last_message_id,lm.content AS last_message_content,
COALESCE(lu.display_name,lu.username) AS last_message_author,lm.created_at AS last_message_at
FROM n_chat_channels c
JOIN n_groups g ON g.group_id=c.group_id AND g.is_active=1 AND g.is_deleted=0
JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:user_id AND gm.status IN ('active','muted')
LEFT JOIN n_chat_channel_mutes cm ON cm.channel_id=c.channel_id AND cm.user_id=:user_id
LEFT JOIN n_chat_messages lm ON lm.message_id=c.last_message_id /* latest */ AND lm.channel_id=c.channel_id AND lm.is_deleted=0/* child:lm */
LEFT JOIN n_users lu ON lu.user_id=lm.author_id
WHERE c.group_id=:group_id AND c.is_deleted=0 AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))";

/// 频道列表确定性排序：依次按分类、排序位、创建时间与频道 ID 升序排列。
const ORDER: &str = " ORDER BY c.category ASC,c.position ASC,c.created_at ASC,c.channel_id ASC";

/// 将频道查询结果行映射为对外 JSON 对象，校验频道类型合法性并按需组装 `last_message` 预览。
pub(crate) fn channel_json(row: &DbRow) -> Result<Value, DbError> {
    let kind = row_text(row, "CHANNEL_TYPE");
    if !matches!(kind.as_str(), "text" | "announcement" | "voice" | "video") {
        return Err(DbError::SchemaNotReady);
    }
    let date = |key| {
        nullable_text(row, key)
            .map(|value| profile_date(&value))
            .unwrap_or_default()
    };
    // 仅当存在有效的最新可见消息 ID 时才输出预览对象，否则序列化为 `null`。
    let last = row_number(row, "LAST_MESSAGE_ID");
    let preview = (last > 0).then(|| json!({
        "message_id": last, "content": row_text(row, "LAST_MESSAGE_CONTENT"),
        "author_name": row_text(row, "LAST_MESSAGE_AUTHOR"), "created_at": date("LAST_MESSAGE_AT")
    }));
    Ok(json!({
        "channel_id":row_number(row,"CHANNEL_ID"),"group_id":row_number(row,"GROUP_ID"),
        "name":row_text(row,"NAME"),"type":kind,"category":nullable_text(row,"CATEGORY").unwrap_or_else(|| "文字频道".into()),
        "position":row_number(row,"POSITION"),"is_private":row_number(row,"IS_PRIVATE")==1,
        "is_muted_by_me":row_number(row,"IS_MUTED_BY_ME")==1,"unread_count":row_number(row,"UNREAD_COUNT"),
        "last_message":preview,"created_at":date("CREATED_AT"),"updated_at":date("UPDATED_AT"),
        "can_manage":row_number(row,"CAN_MANAGE")==1
    }))
}

/// 在抽象查询/插入回调中执行频道列表查询与默认频道懒初始化（便于单元测试无数据库验证并发分支）。
/// 返回 `Ok(None)` 表示用户无权访问该群组；返回 `Ok(Some(items))` 为当前用户可见频道列表。
fn list_in_transaction(
    user: i64,
    group: i64,
    query_rows: impl Fn(&str, BindMap) -> Result<Vec<DbRow>, DbError>,
    insert: impl Fn(&str, BindMap) -> Result<u64, DbError>,
) -> Result<Option<Vec<Value>>, DbError> {
    let group_binds = || BindMap::from([("group_id".into(), DbValue::I64(group))]);
    let member_binds = || {
        let mut binds = group_binds();
        binds.insert("user_id".into(), DbValue::I64(user));
        binds
    };
    let member = || Ok::<_, DbError>(!query_rows(MEMBERSHIP, member_binds())?.is_empty());
    let count = || {
        query_rows(COUNT, group_binds())?
            .first()
            .and_then(|row| row.get("TOTAL"))
            .and_then(DbValue::as_i64)
            .ok_or(DbError::SchemaNotReady)
    };
    // 无锁前置成员校验：非群成员直接拒绝，不触发锁竞争或初始化写入。
    if !member()? {
        return Ok(None);
    }
    // 频道数为 0 时执行双重检查锁定（DCL），在群组行锁保护下安全补建默认频道。
    if count()? == 0 {
        let groups = query_rows(LOCK, group_binds())?;
        let Some(owner) = groups.first() else {
            return Ok(None);
        };
        // 持锁后复核成员资格，防止等待锁期间用户已被移出群组。
        if !member()? {
            return Ok(None);
        }
        // 持锁后复核计数，若其他并发请求已完成初始化则跳过写入。
        if count()? == 0 {
            for (name, kind, category, position) in [
                ("公告板", "announcement", "公告", 10),
                ("综合讨论", "text", "文字频道", 20),
            ] {
                let mut binds = group_binds();
                binds.extend([
                    ("name".into(), DbValue::String(name.into())),
                    ("channel_type".into(), DbValue::String(kind.into())),
                    ("category".into(), DbValue::String(category.into())),
                    ("position".into(), DbValue::I64(position)),
                    (
                        "created_by".into(),
                        DbValue::I64(row_number(owner, "OWNER_ID")),
                    ),
                ]);
                if insert(INSERT, binds)? != 1 {
                    return Err(DbError::SchemaNotReady);
                }
            }
        }
    }
    let rows = query_rows(&format!("{SELECT}{ORDER}"), member_binds())?;
    // 列表为空时复核成员资格，区分“全为私密频道故无可见项”与“查询期间已失去群成员身份”。
    if rows.is_empty() && !member()? {
        return Ok(None);
    }
    Ok(Some(
        rows.iter().map(channel_json).collect::<Result<_, _>>()?,
    ))
}

/// 事务入口：执行频道列表查询并在发生懒初始化时提交新建的默认频道；错误或无权分支统一回滚。
pub(crate) fn execute(
    connection: &oracle::Connection,
    user: u64,
    group: u64,
) -> Result<Option<Vec<Value>>, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let group = i64::try_from(group).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(connection);
    let result = list_in_transaction(
        user,
        group,
        |sql, binds| {
            // 仅包含 `/* latest */` 锚点的频道列表主查询需经过 `Visibility::query` 重写话题可见性条件。
            if sql.contains("/* latest */") {
                Visibility::load(connection)?.query(connection, sql, binds, user, None)
            } else {
                query(connection, sql, binds)
            }
        },
        |sql, binds| Ok(tx.execute(sql, binds)?.rows_affected),
    );
    match result {
        Ok(Some(items)) => match tx.commit() {
            Ok(()) => Ok(Some(items)),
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

/// 获取指定群组可见聊天频道列表的 Axum 路由处理器；无权访问返回 403 并禁止缓存。
pub(crate) async fn list(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let (user, group) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let items = state
            .repository
            .list_chat_channels(user, group)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
            .ok_or_else(|| ApiError::forbidden("无权访问该群组聊天"))?;
        Ok::<_, ApiError>(Json(V2Response::ok(items)))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn denied_member_never_reaches_initialization() {
        let result = list_in_transaction(
            42,
            7,
            |sql, binds| {
                assert_eq!(sql, MEMBERSHIP);
                assert_eq!(binds["user_id"], DbValue::I64(42));
                Ok(vec![])
            },
            |_, _| panic!("unexpected write"),
        )
        .unwrap();
        assert!(result.is_none());
    }

    #[test]
    fn default_initialization_recounts_after_lock_and_propagates_second_insert_failure() {
        for (concurrent, fail_second, expected_writes) in
            [(true, false, 0), (false, false, 2), (false, true, 2)]
        {
            let counts = Cell::new(0);
            let writes = Cell::new(0);
            let locked = Cell::new(false);
            let outcome = list_in_transaction(
                42,
                7,
                |sql, binds| {
                    assert_eq!(binds["group_id"], DbValue::I64(7));
                    Ok(match sql {
                        MEMBERSHIP => vec![DbRow::new()],
                        COUNT => {
                            counts.set(counts.get() + 1);
                            vec![DbRow::from([(
                                "TOTAL".into(),
                                DbValue::I64(if concurrent && locked.get() { 2 } else { 0 }),
                            )])]
                        }
                        LOCK => {
                            locked.set(true);
                            vec![DbRow::from([("OWNER_ID".into(), DbValue::I64(9))])]
                        }
                        sql if sql == format!("{SELECT}{ORDER}") => vec![DbRow::from([(
                            "CHANNEL_TYPE".into(),
                            DbValue::String("text".into()),
                        )])],
                        _ => panic!("unexpected query"),
                    })
                },
                |sql, binds| {
                    assert!(locked.get());
                    assert_eq!(sql, INSERT);
                    assert_eq!(binds["created_by"], DbValue::I64(9));
                    writes.set(writes.get() + 1);
                    if fail_second && writes.get() == 2 {
                        return Err(DbError::SchemaNotReady);
                    }
                    Ok(1)
                },
            );
            assert_eq!(counts.get(), 2);
            assert_eq!(writes.get(), expected_writes);
            if fail_second {
                assert!(outcome.is_err());
            } else {
                let items = outcome.unwrap().unwrap();
                assert_eq!(items[0]["last_message"], Value::Null);
                assert_eq!(items[0]["category"], "文字频道");
            }
        }
    }
}
