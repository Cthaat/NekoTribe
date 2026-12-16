// 跨频道与私信的全局消息搜索模块（`GET /api/v2/chat/messages/search`）。
// 核心流程：严格校验查询串与复合游标，按环境变量门控频道/私信两个数据源的可用性，
// 在单次 Oracle 只读事务快照内先做权限范围收敛再执行全文子串与时间区间检索，
// 最后通过双路 `limit + 1` 内存归并输出全局严格有序的分页结果与 `next_before` 游标。

use crate::{
    auth::{login::js_trim, readiness, sessions::NativeState},
    chat_message_search::Search,
    chat_thread::{
        effective_join_verified, id, load_catalog, offset_minutes, valid_time, CHANNEL_SCOPE,
    },
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Arc};

/// 全局消息搜索的数据源类型；枚举判别值同时作为复合游标中的 `source_rank`，用于时间戳相同时的确定性排序。
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Source {
    /// 一对一私信会话消息。
    Direct = 1,
    /// 群组聊天频道消息。
    Channel = 2,
}

impl Source {
    /// 将请求查询参数中的来源标识解析为 `Source`，拒绝未知取值。
    fn parse(value: &str) -> Result<Self, ApiError> {
        match value {
            "direct" => Ok(Self::Direct),
            "channel" => Ok(Self::Channel),
            _ => Err(invalid()),
        }
    }

    /// 返回对外响应与分页游标中使用的协议名称。
    fn wire(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Channel => "channel",
        }
    }
}

/// 跨源全局倒序分页游标，通过 `(at, source, id)` 三元组精确定位上一页末尾记录。
struct Cursor {
    at: String,
    source: Source,
    id: i64,
}

/// 经严格校验后的全局搜索请求参数模型。
struct Page {
    filters: Search,
    /// 为 `None` 表示同时检索频道与私信（`scope=all` 或省略），否则仅检索指定来源。
    source: Option<Source>,
    before: Option<Cursor>,
    limit: i64,
}

impl Page {
    /// 手动解析并强校验原始查询字符串：拒绝重复键、未知键、非法 UTF-8/百分号编码、
    /// 空或超长关键词（1..=400 字节）、`limit > 50`、倒置时间区间以及不完整的游标三元组。
    fn parse(query: &str) -> Result<Self, ApiError> {
        let mut source = None;
        let mut limit = 20;
        let (mut before_at, mut before_kind, mut before_id) = (None, None, None);
        let mut seen = BTreeSet::new();
        let mut filters = Search::default();
        for pair in query.split('&').filter(|pair| !pair.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let (key, value) = (decode(key)?, decode(value)?);
            // 禁止同一查询键重复出现，避免代理与服务端解析歧义。
            if !seen.insert(key.clone()) {
                return Err(invalid());
            }
            match key.as_str() {
                "q" => {
                    let value = js_trim(&value);
                    if !(1..=400).contains(&value.len()) {
                        return Err(invalid());
                    }
                    filters.keyword = Some(value.to_owned());
                }
                "sender_id" => filters.sender_id = Some(id(&value)?),
                "start_at" => filters.start_at = Some(range_time(&value)?),
                "end_at" => filters.end_at = Some(range_time(&value)?),
                "scope" if value == "all" => {}
                "scope" => source = Some(Source::parse(&value)?),
                "limit" => limit = id(&value)?,
                "before_at" if valid_time(&value) => before_at = Some(value),
                "before_kind" => before_kind = Some(Source::parse(&value)?),
                "before_id" => before_id = Some(id(&value)?),
                _ => return Err(invalid()),
            }
        }
        // 全局搜索强制要求提供非空关键词，且半开时间区间 `[start_at, end_at)` 必须严格非空。
        if limit > 50
            || filters.keyword.is_none()
            || filters
                .start_at
                .zip(filters.end_at)
                .is_some_and(|(start, end)| start >= end)
        {
            return Err(invalid());
        }
        // 复合游标的三个字段必须同时提供或同时缺省，防止半残游标造成漏数据或重复。
        let before = match (before_at, before_kind, before_id) {
            (Some(at), Some(source), Some(id)) => Some(Cursor { at, source, id }),
            (None, None, None) => None,
            _ => return Err(invalid()),
        };
        Ok(Self {
            filters,
            source,
            before,
            limit,
        })
    }

    /// 判断本次查询范围是否需要访问指定数据源。
    fn includes(&self, source: Source) -> bool {
        self.source.is_none_or(|selected| selected == source)
    }

    /// 构造单数据源 SQL 执行所需的绑定参数；抓取上限设为 `limit + 1` 以便归并后精确判断 `has_next`。
    fn binds(&self, viewer: i64, source: Source, offset: i64) -> BindMap {
        fn timestamp(value: Option<DateTime<Utc>>) -> DbValue {
            value.map_or(DbValue::Null, |at| {
                DbValue::String(at.to_rfc3339_opts(SecondsFormat::Micros, true))
            })
        }
        let (at, rank, id) = self
            .before
            .as_ref()
            .map_or((DbValue::Null, 0, 0), |cursor| {
                (
                    DbValue::String(cursor.at.clone()),
                    cursor.source as i64,
                    cursor.id,
                )
            });
        BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("offset_minute".into(), DbValue::I64(offset)),
            (
                "search_keyword".into(),
                self.filters
                    .keyword
                    .clone()
                    .map_or(DbValue::Null, DbValue::String),
            ),
            (
                "sender_id".into(),
                self.filters.sender_id.map_or(DbValue::Null, DbValue::I64),
            ),
            ("start_at".into(), timestamp(self.filters.start_at)),
            ("end_at".into(), timestamp(self.filters.end_at)),
            ("source_rank".into(), DbValue::I64(source as i64)),
            ("before_at".into(), at),
            ("before_rank".into(), DbValue::I64(rank)),
            ("before_id".into(), DbValue::I64(id)),
            ("cap".into(), DbValue::I64(self.limit + 1)),
        ])
    }
}

/// 严格解码 URL 表单编码片段（`+` 转空格、`%XX` 十六进制解码），任何非法转义或无效 UTF-8 均返回参数错误。
fn decode(raw: &str) -> Result<String, ApiError> {
    let mut input = raw.bytes();
    let mut output = Vec::with_capacity(raw.len());
    while let Some(byte) = input.next() {
        output.push(match byte {
            b'+' => b' ',
            b'%' => {
                let mut hex = || {
                    input
                        .next()
                        .and_then(|b| (b as char).to_digit(16))
                        .ok_or_else(invalid)
                };
                ((hex()? << 4) | hex()?) as u8
            }
            _ => byte,
        });
    }
    String::from_utf8(output).map_err(|_| invalid())
}

/// 严格解析带显式时区偏移的 RFC3339 时间参数（允许 0~6 位微秒小数、`Z`/`z` 或 `±HH:MM`），
/// 校验年份在 `1..=9999` 且排除闰秒，最终归一化为 UTC 时间戳。
fn range_time(raw: &str) -> Result<DateTime<Utc>, ApiError> {
    if !raw.is_ascii() || raw.len() < 20 || !matches!(raw.as_bytes()[10], b'T' | b't') {
        return Err(invalid());
    }
    let suffix = &raw[19..];
    // 可选小数秒精度限制在 1..=6 位，以匹配 Oracle `FF6` 微秒时间戳精度。
    let zone = if let Some(tail) = suffix.strip_prefix('.') {
        let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
        if !(1..=6).contains(&digits) {
            return Err(invalid());
        }
        &tail[digits..]
    } else {
        suffix
    };
    let b = zone.as_bytes();
    if !matches!(zone, "Z" | "z")
        && !(b.len() == 6
            && matches!(b[0], b'+' | b'-')
            && b[3] == b':'
            && [b[1], b[2], b[4], b[5]].iter().all(u8::is_ascii_digit))
    {
        return Err(invalid());
    }
    let instant = DateTime::parse_from_rfc3339(raw)
        .map_err(|_| invalid())?
        .to_utc();
    if !(1..=9999).contains(&instant.year()) || instant.timestamp_subsec_nanos() >= 1_000_000_000 {
        return Err(invalid());
    }
    Ok(instant)
}

/// 频道搜索数据源所需的运行期配置：schema 校验目录以及消息表、成员表写入时区偏移（分钟）。
struct ChannelSettings {
    catalog: Value,
    message_offset: i64,
    membership_offset: i64,
}

/// 全局消息搜索的双数据源门控配置；对应字段为 `None` 时请求该数据源将返回 50301。
struct Settings {
    channel: Option<ChannelSettings>,
    direct_offset: Option<i64>,
}

/// 从环境变量读取固定时区偏移并转换为分钟数。
fn configured_offset(name: &str) -> Option<i64> {
    offset_minutes(&std::env::var(name).ok()?)
}

impl Settings {
    /// 启动时根据环境变量装配频道与私信数据源配置：缺失任一安全前置声明时自动关闭对应数据源。
    fn load() -> Self {
        let channel = || {
            // 仅当部署确认成员加入时间语义可靠、目录完整且双表时区偏移均已显式配置时才开放频道搜索。
            if !effective_join_verified() {
                return None;
            }
            Some(ChannelSettings {
                catalog: load_catalog()?,
                message_offset: configured_offset("NEKOTRIBE_B22_CHANNEL_MESSAGE_UTC_OFFSET")?,
                membership_offset: configured_offset(
                    "NEKOTRIBE_B22_CHANNEL_MEMBERSHIP_UTC_OFFSET",
                )?,
            })
        };
        // The frozen schema only represents global deletion. Until a per-viewer
        // removal authority is frozen, any deployment offering one keeps this source closed.
        // 当前冻结的私信表结构仅支持全局删除，需显式声明不存在单边删消息机制且配置时区偏移后才开放私信搜索。
        let direct_offset = (std::env::var("NEKOTRIBE_B22_DIRECT_REMOVAL_BASIS").as_deref()
            == Ok("verified-no-per-user-removals"))
        .then(|| configured_offset("NEKOTRIBE_B22_DIRECT_MESSAGE_UTC_OFFSET"))
        .flatten();
        Self {
            channel: channel(),
            direct_offset,
        }
    }
}

/// 注册全局消息搜索子路由；环境变量 `NEKOTRIBE_B22_MESSAGE_SEARCH=0` 时直接关闭路由挂载。
pub(crate) fn router() -> Router<NativeState> {
    if std::env::var("NEKOTRIBE_B22_MESSAGE_SEARCH").as_deref() == Ok("0") {
        return Router::new();
    }
    Router::new().route(
        "/api/v2/chat/messages/search",
        get(read).layer(Extension(Arc::new(Settings::load()))),
    )
}

// Root authorization in CHANNEL_SCOPE precedes the text match and each page.
/// 频道候选消息 CTE：紧跟 `CHANNEL_SCOPE` 鉴权视图，将已授权消息的本地写入时间按配置偏移换算为 UTC。
const CHANNEL_CANDIDATES: &str = "
, candidates AS (
    SELECT m.message_id,m.author_id AS sender_id,m.channel_id AS source_id,m.content,
      m.created_at-NUMTODSINTERVAL(:offset_minute,'MINUTE') AS created_utc
    FROM readable m
)
";

// This is the same active-participant, bilateral-block and live conversation
// predicate as direct_typing_peer, applied to the entire authorized set.
/// 私信候选消息 CTE：在全文匹配前先限定双方账号活跃、会话与消息未删除、发送者合法且无双向拉黑，并换算为 UTC。
const DIRECT_CANDIDATES: &str = "
WITH candidates AS (
    SELECT m.message_id,m.sender_id,m.conversation_id AS source_id,m.content,
      m.created_at-NUMTODSINTERVAL(:offset_minute,'MINUTE') AS created_utc
    FROM n_direct_conversations c
    JOIN n_users lo ON lo.user_id=c.user_low_id AND lo.is_active=1 AND lo.status='active'
    JOIN n_users hi ON hi.user_id=c.user_high_id AND hi.is_active=1 AND hi.status='active'
    JOIN n_direct_messages m ON m.conversation_id=c.conversation_id AND m.is_deleted=0
      AND m.sender_id IN (c.user_low_id,c.user_high_id)
    WHERE c.is_deleted=0 AND :viewer_id IN (c.user_low_id,c.user_high_id)
      AND NOT EXISTS (
        SELECT 1 FROM n_user_blocks b
        WHERE (b.user_id=c.user_low_id AND b.target_user_id=c.user_high_id)
           OR (b.user_id=c.user_high_id AND b.target_user_id=c.user_low_id)
      )
)
";

/// 双源共用的关键词、发送者、半开时间区间 `[start_utc, end_utc)` 与复合游标倒序分页 SQL 尾段。
const HITS: &str = r#"
, boundaries AS (
    SELECT TO_TIMESTAMP(:start_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS start_utc,
           TO_TIMESTAMP(:end_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS end_utc,
           TO_TIMESTAMP(:before_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS before_utc
    FROM dual
)
SELECT m.message_id,m.sender_id,m.source_id,m.content,
       TO_CHAR(m.created_utc,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS created_at
FROM candidates m CROSS JOIN boundaries t
WHERE INSTR(LOWER(m.content),LOWER(:search_keyword))>0
  AND (:sender_id IS NULL OR m.sender_id=:sender_id)
  AND (t.start_utc IS NULL OR m.created_utc>=t.start_utc)
  AND (t.end_utc IS NULL OR m.created_utc<t.end_utc)
  AND (t.before_utc IS NULL OR m.created_utc<t.before_utc OR
    (m.created_utc=t.before_utc AND
      (:source_rank<:before_rank OR (:source_rank=:before_rank AND m.message_id<:before_id))))
ORDER BY m.created_utc DESC,m.message_id DESC FETCH FIRST :cap ROWS ONLY
"#;

/// 单条搜索命中记录，作为跨源内存归并排序与 JSON 投影的中间载体。
struct Hit {
    source: Source,
    id: i64,
    source_id: i64,
    sender_id: i64,
    content: Option<String>,
    at: String,
}

impl Hit {
    /// 从查询行构造 `Hit`，严格校验 ID 安全范围与 UTC 时间格式；私信正文经 `visible_content` 剥离内部扩展标记。
    fn from_row(row: DbRow, source: Source) -> Result<Self, DbError> {
        let number = |key| {
            row.get(key)
                .and_then(DbValue::as_i64)
                .filter(|id| (1..=crate::notification_websocket::MAX_SOCKET_ID as i64).contains(id))
                .ok_or(DbError::SchemaNotReady)
        };
        let at = row
            .get("CREATED_AT")
            .and_then(DbValue::as_str)
            .filter(|at| valid_time(at))
            .ok_or(DbError::SchemaNotReady)?
            .to_owned();
        let content = row.get("CONTENT").and_then(DbValue::as_str).map(|text| {
            if source == Source::Direct {
                crate::direct_extras::visible_content(text).into()
            } else {
                text.into()
            }
        });
        Ok(Self {
            source,
            id: number("MESSAGE_ID")?,
            source_id: number("SOURCE_ID")?,
            sender_id: number("SENDER_ID")?,
            content,
            at,
        })
    }

    /// 投影为对外接口 JSON 项，按来源互斥输出 `channel_id` 或 `conversation_id`。
    fn project(self) -> Value {
        json!({
            "kind": self.source.wire(),
            "message_id": self.id,
            "channel_id": (self.source == Source::Channel).then_some(self.source_id),
            "conversation_id": (self.source == Source::Direct).then_some(self.source_id),
            "sender_id": self.sender_id,
            "content": self.content,
            "created_at": self.at
        })
    }
}

/// 在单次只读事务快照内执行跨源全局搜索并完成内存归并分页。
/// 任一被请求的数据源未就绪时立即返回 `SchemaNotReady`（由上层转为 50301）；结束时始终回滚释放只读事务。
fn search(
    db: &oracle::Connection,
    settings: &Settings,
    viewer: i64,
    page: Page,
) -> Result<Value, DbError> {
    // 开启只读事务以保证频道与私信两条查询读取同一时间点的数据库快照。
    db.execute("SET TRANSACTION READ ONLY", &[])?;
    let tx = OracleTx::new(db);
    let result: Result<Value, DbError> = (|| {
        // 请求涉及的数据源必须已通过环境配置门控，否则拒绝部分结果降级。
        let channel = page
            .includes(Source::Channel)
            .then(|| settings.channel.as_ref().ok_or(DbError::SchemaNotReady))
            .transpose()?;
        let direct = page
            .includes(Source::Direct)
            .then(|| settings.direct_offset.ok_or(DbError::SchemaNotReady))
            .transpose()?;
        let mut hits = Vec::new();
        if let Some(config) = channel {
            // 校验话题相关表结构已就绪，并传入 `membership_delta` 对齐成员加入时间与消息时间的时区差。
            readiness::check_chat_threads(db, &config.catalog)?;
            let mut binds = page.binds(viewer, Source::Channel, config.message_offset);
            binds.insert("channel_id".into(), DbValue::Null);
            binds.insert(
                "membership_delta".into(),
                DbValue::I64(config.message_offset - config.membership_offset),
            );
            for row in query(
                db,
                &format!("{CHANNEL_SCOPE}{CHANNEL_CANDIDATES}{HITS}"),
                binds,
            )? {
                hits.push(Hit::from_row(row, Source::Channel)?);
            }
        }
        if let Some(offset) = direct {
            let binds = page.binds(viewer, Source::Direct, offset);
            for row in query(db, &format!("{DIRECT_CANDIDATES}{HITS}"), binds)? {
                hits.push(Hit::from_row(row, Source::Direct)?);
            }
        }
        // A source-local limit+1 cannot discard any of the global first limit+1.
        // 每个数据源各自取回最多 limit+1 条后再按 `(at DESC, source DESC, id DESC)` 全局归并，数学上可确保不错过全局前 limit+1 条。
        hits.sort_unstable_by(|left, right| {
            (&right.at, right.source, right.id).cmp(&(&left.at, left.source, left.id))
        });
        let has_next = hits.len() > page.limit as usize;
        hits.truncate(page.limit as usize);
        let next = if has_next {
            let last = hits.last().ok_or(DbError::SchemaNotReady)?;
            json!({"before_at": last.at, "before_kind": last.source.wire(), "before_id": last.id})
        } else {
            Value::Null
        };
        let data: Vec<_> = hits.into_iter().map(Hit::project).collect();
        Ok(json!({"code": 200, "message": "success", "data": data,
            "meta": {"has_next": has_next, "next_before": next}}))
    })();
    // 无论查询成功与否都回滚以结束只读事务，避免连接归还连接池时残留事务状态。
    let rollback = tx.rollback();
    let response = result?;
    rollback?;
    Ok(response)
}

/// 构造统一的 400 搜索参数错误响应。
fn invalid() -> ApiError {
    ApiError::bad_request("消息搜索参数错误")
}

/// 构造统一的 50301 搜索暂不可用响应（用于数据源关闭、连接池缺失或 schema 未就绪场景）。
fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "消息搜索暂不可用")
}

/// 全局消息搜索 Axum 路由处理器：校验身份与查询串后在阻塞线程池执行只读搜索，并强制响应不缓存。
async fn read(
    State(state): State<NativeState>,
    Extension(settings): Extension<Arc<Settings>>,
    pool: Option<Extension<OraclePool>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let actor = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let viewer = i64::try_from(actor).map_err(|_| unavailable())?;
        let page = Page::parse(uri.query().unwrap_or_default())?;
        let Extension(pool) = pool.ok_or_else(unavailable)?;
        pool.run_blocking(move |db| search(db, &settings, viewer, page))
            .await
            .map(Json)
            .map_err(|_| unavailable())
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

    #[test]
    fn accepts_bound_literal_text_and_only_complete_cursor() {
        let page = Page::parse(
            "q=%25_%5C&before_at=2026-11-29T17:18:19.123456Z&before_kind=channel&before_id=8",
        )
        .unwrap();
        assert_eq!(page.filters.keyword.as_deref(), Some("%_\\"));
        assert_eq!(page.before.unwrap().source, Source::Channel);
        for query in [
            "q=",
            "q=a&q=b",
            "q=a&scope=all&scope=direct",
            "q=a&before_id=1",
            "q=a&limit=51",
            "q=a&before_kind=group",
            "q=a&mark_read=1",
        ] {
            assert!(Page::parse(query).is_err());
        }
    }

    #[test]
    fn range_is_exact_and_malformed_query_bytes_are_rejected() {
        let page = Page::parse(
            "q=x&start_at=2026-11-29T19:18:19.123456%2B02:00&end_at=2026-11-29T17:18:19.123457Z",
        )
        .unwrap();
        assert_eq!(
            page.filters.end_at.unwrap().timestamp_micros()
                - page.filters.start_at.unwrap().timestamp_micros(),
            1
        );
        for query in [
            "q=%FF",
            "q=%",
            "q=a&start_at=2026-11-29T17:18:19.1234567Z",
            "q=a&start_at=2026-11-29T17:18:19.123456",
        ] {
            assert!(Page::parse(query).is_err());
        }
    }
}
