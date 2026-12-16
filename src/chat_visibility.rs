// 聊天消息可见性探测与 SQL 动态重写模块（B22 话题可见性层）。
//
// 职责：
// 1. 探测当前 Oracle schema 中 `N_CHAT_MESSAGES.THREAD_ROOT_ID` 列及迁移账本状态，发现结构漂移时 fail-closed；
// 2. 在未安装话题列时透明直通旧版 SQL；已安装话题列时，将模板 SQL 中的可见性注释占位符
//    （`/* child:* */`、`/* quote */`、`/* exact */`、`/* tombstone */`、`/* last read */`、`/* latest */`、`/* thread fields */`）
//    改写为符合入群时间界限、拉黑隔离与单层话题规则的 SQL，并按需注入 `CHANNEL_SCOPE` CTE。
// 关键不变量：当数据库已安装 `thread_root_id` 但运行环境尚未核验入群时间偏移（`delta == None`）时，
// 仅放行无子回复的普通消息（`ordinary`），完全屏蔽所有话题根与回复，防止未授权泄露。

use crate::{
    auth::session_repository::row_number,
    chat_thread::{effective_join_verified, offset_minutes, CHANNEL_SCOPE},
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
};

/// 只读探测当前会话 schema 归属、`N_CHAT_MESSAGES` 表与 `THREAD_ROOT_ID` 列形态，
/// 以及 `N_SCHEMA_MIGRATIONS` 账本表/同义词是否存在，用于防漂移与防对象遮蔽校验。
const SHAPE: &str = "SELECT
  CASE WHEN USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') THEN 1 ELSE 0 END AS owner_ok,
  (SELECT COUNT(*) FROM user_tables WHERE table_name='N_CHAT_MESSAGES' AND temporary='N') AS messages,
  (SELECT COUNT(*) FROM user_tab_cols
    WHERE table_name='N_CHAT_MESSAGES' AND column_name='THREAD_ROOT_ID') AS thread_column,
  (SELECT COUNT(*) FROM user_tab_cols WHERE table_name='N_CHAT_MESSAGES'
     AND column_name='THREAD_ROOT_ID' AND data_type='NUMBER' AND data_precision=19
     AND data_scale=0 AND nullable='Y' AND hidden_column='NO' AND virtual_column='NO') AS thread_shape,
  (SELECT COUNT(*) FROM user_tables WHERE table_name='N_SCHEMA_MIGRATIONS' AND temporary='N') AS ledger,
  (SELECT COUNT(*) FROM user_objects WHERE object_name='N_SCHEMA_MIGRATIONS') AS ledger_alias,
  (SELECT COUNT(*) FROM all_synonyms
    WHERE owner='PUBLIC' AND synonym_name='N_SCHEMA_MIGRATIONS') AS public_alias
FROM dual";

/// 聊天可见性运行态描述，决定 SQL 改写策略与是否注入 `CHANNEL_SCOPE` CTE。
pub(crate) struct Visibility {
    /// 数据库中是否已完整安装 `N_CHAT_MESSAGES.THREAD_ROOT_ID`（`NUMBER(19)` 可空非隐藏非虚拟列）。
    installed: bool,
    /// 已通过入群时间基准与消息/成员 UTC 偏移核验时的分钟差值；`None` 表示尚未获得话题读取授权。
    delta: Option<i64>,
}

impl Visibility {
    /// 探测当前连接的表结构与迁移账本一致性并构建 `Visibility` 实例。
    ///
    /// 若 schema 归属不匹配、核心表缺失、列类型异常，或账本声称已执行 B22 话题迁移却缺少该列
    /// （含账本被同义词/同名对象遮蔽的情形），均返回 `DbError::SchemaNotReady` 拒绝继续服务。
    pub(crate) fn load(conn: &oracle::Connection) -> Result<Self, DbError> {
        let rows = query(conn, SHAPE, BindMap::new())?;
        let row = rows.first().ok_or(DbError::SchemaNotReady)?;
        let num = |field| row_number(row, field);
        if num("OWNER_OK") != 1 || num("MESSAGES") != 1 {
            return Err(DbError::SchemaNotReady);
        }
        let installed = match (num("THREAD_COLUMN"), num("THREAD_SHAPE")) {
            // 列存在且类型/精度/可空性/非隐藏非虚拟属性完全吻合契约。
            (1, 1) => true,
            (0, 0) => {
                // 列尚未安装时，仍须核验迁移账本未错误宣称已完成话题迁移，防止半成品状态放行。
                if num("LEDGER") == 1 {
                    let claimed = query(
                        conn,
                        "SELECT step_id FROM n_schema_migrations
                       WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')",
                        BindMap::new(),
                    )?;
                    if !claimed.is_empty() {
                        return Err(DbError::SchemaNotReady);
                    }
                } else if num("LEDGER_ALIAS") != 0 || num("PUBLIC_ALIAS") != 0 {
                    // 账本表不存在但存在同名私有对象或公共同义词时视为环境异常，避免误判。
                    return Err(DbError::SchemaNotReady);
                }
                false
            }
            // 列存在但形态与契约不符（例如精度错误、非空或虚拟列），立即 fail-closed。
            _ => return Err(DbError::SchemaNotReady),
        };
        let delta = installed.then(grant_delta).flatten();
        Ok(Self { installed, delta })
    }

    /// 返回当前数据库是否已安装话题列。
    pub(crate) fn installed(&self) -> bool {
        self.installed
    }

    /// 返回当前运行态是否同时安装了话题列并通过入群偏移授权校验。
    pub(crate) fn grant_proven(&self) -> bool {
        self.delta.is_some()
    }

    /// 生成判断消息属于 `readable` CTE 的 SQL 谓词；无授权偏移时退化为恒假 `1=0`。
    fn readable(&self, alias: &str) -> String {
        if self.delta.is_none() {
            return "1=0".into();
        }
        format!(
            "EXISTS (SELECT 1 FROM readable vr WHERE vr.message_id={alias}.message_id
            AND vr.channel_id={alias}.channel_id AND vr.group_id={alias}.group_id)"
        )
    }

    /// 生成判断消息为“普通顶层消息”的谓词：自身非话题回复且名下不存在任何话题子消息。
    fn ordinary(alias: &str) -> String {
        format!(
            "({alias}.thread_root_id IS NULL AND NOT EXISTS (
             SELECT 1 FROM n_chat_messages ch WHERE ch.thread_root_id={alias}.message_id
               AND ch.channel_id={alias}.channel_id AND ch.group_id={alias}.group_id
            ))"
        )
    }

    /// 生成主消息流/未读游标等场景的可见性谓词：普通顶层消息恒可见，话题相关消息需通过 `readable` 鉴权。
    fn children(&self, alias: &str) -> String {
        format!("({} OR {})", Self::ordinary(alias), self.readable(alias))
    }

    /// 生成被引用回复消息（别名 `rm`）的可见性谓词：有授权时走 `readable`，否则仅允许引用普通顶层消息。
    fn quote(&self) -> String {
        if self.delta.is_some() {
            return self.readable("rm");
        }
        Self::ordinary("rm")
    }

    /// 生成已软删除消息墓碑（用于实时删除广播）的可见性谓词：
    /// 无授权时仅放行普通顶层消息；有授权时要求该消息落在 `eligible_messages` 中，且若为话题回复则其根消息仍可见。
    fn tombstone(&self) -> String {
        if self.delta.is_none() {
            return Self::ordinary("m");
        }
        "EXISTS (SELECT 1 FROM eligible_messages e WHERE e.message_id=m.message_id
          AND (e.thread_root_id IS NULL OR EXISTS (SELECT 1 FROM readable r
            WHERE r.message_id=e.thread_root_id AND r.thread_root_id IS NULL
              AND r.channel_id=e.channel_id AND r.group_id=e.group_id)))"
            .into()
    }

    /// 按当前 `Visibility` 状态重写模板 SQL 中的占位标记并执行查询。
    ///
    /// - 当话题列未安装时直接透传原 SQL（其中的注释标记在 Oracle 中自然无副作用）；
    /// - 当话题列已安装时替换各类过滤/投影占位符；若改写后 SQL 引用了 `readable` 或 `eligible_messages` CTE，
    ///   则自动把 `CHANNEL_SCOPE` 前置或并入已有 `WITH` 子句，并绑定独立的 `:thread_viewer`、`:thread_channel` 与 `:membership_delta`。
    pub(crate) fn query(
        &self,
        conn: &oracle::Connection,
        sql: &str,
        mut binds: BindMap,
        viewer: i64,
        channel: Option<i64>,
    ) -> Result<Vec<DbRow>, DbError> {
        if !self.installed {
            return query(conn, sql, binds);
        }
        let mut statement = sql
            .replace("/* child:m */", &format!(" AND {}", self.children("m")))
            .replace("/* child:lm */", &format!(" AND {}", self.children("lm")))
            .replace(
                "/* quote */",
                &format!(" AND rm.group_id=m.group_id AND {}", self.quote()),
            )
            .replace("/* exact */", &format!(" AND {}", self.readable("m")))
            .replace("/* tombstone */", &format!(" AND {}", self.tombstone()));
        // 过滤频道已读位点，避免把对查看者不可见的话题消息 ID 暴露为 `last_read_message_id`。
        if statement.contains("/* last read */") {
            statement = statement.replace("r.last_read_message_id /* last read */", &format!(
                "(SELECT m.message_id FROM n_chat_messages m
                  WHERE m.channel_id=r.channel_id AND m.message_id=r.last_read_message_id AND m.is_deleted=0 AND {}) AS last_read_message_id",
                self.children("m")
            ));
        }
        // 重新计算查看者可见范围内的频道最新消息 ID，避免汇总指针指向不可见的话题消息。
        if statement.contains("/* latest */") {
            statement = statement.replace("c.last_message_id /* latest */", &format!(
                "(SELECT MAX(m.message_id) FROM n_chat_messages m
                  WHERE m.channel_id=c.channel_id AND m.group_id=c.group_id AND m.is_deleted=0 AND {})",
                self.children("m")
            ));
        }
        // 展开话题元字段：有授权时动态统计顶层消息下可见回复数，无授权时回复数恒返回 0。
        if statement.contains("/* thread fields */") {
            let fields = match self.delta {
                Some(_) => {
                    ", m.thread_root_id,
                  CASE WHEN m.thread_root_id IS NULL THEN
                    (SELECT COUNT(*) FROM readable tc WHERE tc.thread_root_id=m.message_id
                     AND tc.channel_id=m.channel_id AND tc.group_id=m.group_id)
                  ELSE 0 END AS thread_reply_count"
                }
                None => ", m.thread_root_id, 0 AS thread_reply_count",
            };
            statement = statement.replace("/* thread fields */", fields);
        }
        // 仅当最终 SQL 确实引用了 CTE 时才注入 `CHANNEL_SCOPE`，并使用独立参数名避免与调用方现有绑定冲突。
        if let Some(delta) = self.delta {
            if statement.contains("FROM readable ") || statement.contains("FROM eligible_messages ")
            {
                let scope = CHANNEL_SCOPE
                    .replace(":viewer_id", ":thread_viewer")
                    .replace(":channel_id", ":thread_channel");
                statement = if let Some(tail) = statement.strip_prefix("WITH ") {
                    format!("{scope}, {tail}")
                } else {
                    format!("{scope} {statement}")
                };
                binds.extend([
                    ("thread_viewer".into(), DbValue::I64(viewer)),
                    (
                        "thread_channel".into(),
                        channel.map_or(DbValue::Null, DbValue::I64),
                    ),
                    ("membership_delta".into(), DbValue::I64(delta)),
                ]);
            }
        }
        query(conn, &statement, binds)
    }
}

/// 判断任一 B22 候选特性开关是否处于开启状态（环境变量未显式设为 `"0"` 即视为开启）。
pub(crate) fn candidate_enabled() -> bool {
    [
        "NEKOTRIBE_B22_THREAD_READ",
        "NEKOTRIBE_B22_MESSAGE_SEARCH",
        "NEKOTRIBE_B22_THREAD_WRITE",
        "NEKOTRIBE_B22_CALL_HISTORY",
        "NEKOTRIBE_B22_CALL_RECORD",
    ]
    .into_iter()
    .any(|key| std::env::var(key).as_deref() != Ok("0"))
}

/// 在入群基准已核验的前提下，计算消息表与成员表写入时区偏移之差（单位：分钟）。
fn grant_delta() -> Option<i64> {
    if !effective_join_verified() {
        return None;
    }
    let messages =
        offset_minutes(&std::env::var("NEKOTRIBE_B22_CHANNEL_MESSAGE_UTC_OFFSET").ok()?)?;
    let membership =
        offset_minutes(&std::env::var("NEKOTRIBE_B22_CHANNEL_MEMBERSHIP_UTC_OFFSET").ok()?)?;
    Some(messages - membership)
}
