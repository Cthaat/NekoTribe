// 聊天消息搜索过滤解析与 Oracle SQL 谓词拼装模块。
//
// 职责：同时为群组频道历史（`Scope::Channel`）与私聊历史（`Scope::Direct`）提供统一的搜索参数解析、
// 边界校验与参数化 SQL 条件生成，避免各业务入口重复解析或引入 SQL 注入风险。
// 契约来源：`contracts/requirements/chat-message-search.json`（定义关键词字节上限与各字段 SQL 谓词模板）。

use crate::{
    auth::login::js_trim,
    db::{oracle::BindMap, value::DbValue},
    httpx::errors::ApiError,
    notification_websocket::MAX_SOCKET_ID,
};
use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use serde::Deserialize;
use std::sync::OnceLock;

/// 对应 `chat-message-search.json` 契约的顶层配置。
#[derive(Deserialize)]
struct Contract {
    /// 关键词（UTF-8 编码、去首尾空白后）允许的最大字节数。
    max_keyword_bytes: usize,
    /// 各过滤维度的参数化 SQL 谓词模板。
    sql: Sql,
}

/// 契约中各搜索条件的 SQL 模板，其中 `{message}` 会在拼装时替换为实际表别名。
#[derive(Deserialize)]
struct Sql {
    keyword: String,
    channel_sender: String,
    direct_sender: String,
    start: String,
    end: String,
}

/// 懒加载并缓存消息搜索契约配置；该 JSON 在编译期嵌入，解析失败视为构建缺陷。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../contracts/requirements/chat-message-search.json"
        ))
        .expect("valid chat message search contract")
    })
}

/// 经过校验与归一化后的消息搜索条件集合。
///
/// 所有字段均为可选，组合查询时按逻辑与（AND）生效；时间边界已截断至毫秒并统一为 UTC。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Search {
    /// 去除首尾空白后的字面量搜索关键词（不包含空串）。
    pub keyword: Option<String>,
    /// 精确匹配的发送者用户 ID（限制在 JS 安全正整数范围内）。
    pub sender_id: Option<i64>,
    /// 起始时间下界（包含，对应 SQL `>=`）。
    pub start_at: Option<DateTime<Utc>>,
    /// 结束时间上界（不包含，对应 SQL `<`）。
    pub end_at: Option<DateTime<Utc>>,
}

/// 搜索目标所属的消息表作用域，用于决定 SQL 表别名与发送者列名映射。
#[derive(Clone, Copy)]
pub(crate) enum Scope {
    /// 群组频道消息表（别名 `m`，发送者列 `author_id`）。
    Channel,
    /// 私聊消息表（别名 `dm`，发送者列 `sender_id`）。
    Direct,
}

impl Search {
    /// 解析并严格校验原始 URL 查询串中的搜索参数（`q`、`sender_id`、`start_at`、`end_at`）。
    ///
    /// 不变量：
    /// - 同一参数名不得重复出现，防止前后覆盖造成歧义；
    /// - `q` 按 JS 空白规则裁剪后按字节长度受 `max_keyword_bytes` 限制，纯空白视作未传；
    /// - `sender_id` 必须是不含前导零的十进制正整数且不超过 `MAX_SOCKET_ID`；
    /// - 若同时传入 `start_at` 与 `end_at`，毫秒截断后必须严格满足 `start_at < end_at`。
    pub(crate) fn parse(query: &str) -> Result<Self, ApiError> {
        let uri = reqwest::Url::parse(&format!("http://localhost/?{query}"))
            .map_err(|_| ApiError::bad_request("搜索参数错误"))?;
        // 抽取单个查询参数；若同名键出现多次则直接判为非法请求。
        let parameter = |key: &str| {
            let mut matches = uri.query_pairs().filter(|(name, _)| name == key);
            let value = matches.next().map(|(_, value)| value);
            if matches.next().is_some() {
                return Err(invalid(key));
            }
            Ok(value)
        };
        let keyword = parameter("q")?.map(|value| js_trim(&value).to_owned());
        if keyword
            .as_ref()
            .is_some_and(|value| value.len() > contract().max_keyword_bytes)
        {
            return Err(invalid("q"));
        }
        // 校验发送者 ID：仅接受规范的十进制正整数且不超出前端安全整数上限。
        let sender_id = parameter("sender_id")?
            .map(|raw| {
                raw.parse::<u64>()
                    .ok()
                    .filter(|id| {
                        (1..=MAX_SOCKET_ID).contains(id)
                            && !raw.starts_with('0')
                            && raw.bytes().all(|byte| byte.is_ascii_digit())
                    })
                    .map(|id| id as i64)
                    .ok_or_else(|| invalid("sender_id"))
            })
            .transpose()?;
        let start_at = parameter("start_at")?
            .map(|raw| timestamp(&raw, "start_at"))
            .transpose()?;
        let end_at = parameter("end_at")?
            .map(|raw| timestamp(&raw, "end_at"))
            .transpose()?;
        // SQL 时间区间采用左闭右开 `[start_at, end_at)`，相等（含截断后同毫秒）或倒挂区间均无意义，直接拒绝。
        if start_at
            .zip(end_at)
            .is_some_and(|(start, end)| start >= end)
        {
            return Err(invalid("end_at"));
        }
        Ok(Self {
            // 纯空白关键词不构成有效搜索条件，归一化为 `None`。
            keyword: keyword.filter(|value| !value.is_empty()),
            sender_id,
            start_at,
            end_at,
        })
    }

    /// 判断当前是否未启用任何过滤条件（调用方可据此决定是否允许推进已读游标等附加行为）。
    pub(crate) fn is_empty(&self) -> bool {
        self.keyword.is_none()
            && self.sender_id.is_none()
            && self.start_at.is_none()
            && self.end_at.is_none()
    }

    /// Both history statements reuse this predicate and the same filter bindings.
    /// 按指定作用域拼装附加的 `AND ...` SQL 过滤片段，并将对应的绑定变量写入 `binds`。
    ///
    /// 关键词采用契约中的 `INSTR(LOWER(...), LOWER(:search_keyword)) > 0` 字面匹配，
    /// 避免 `LIKE` 通配符转义歧义；起止时间格式化为带偏移的毫秒级 RFC3339 字符串供 Oracle `TO_TIMESTAMP_TZ` 解析。
    pub(crate) fn predicates(&self, scope: Scope, binds: &mut BindMap) -> String {
        let sql = &contract().sql;
        let (alias, sender) = match scope {
            Scope::Channel => ("m", &sql.channel_sender),
            Scope::Direct => ("dm", &sql.direct_sender),
        };
        // 输出 `+00:00` 显式数字时区偏移而非 `Z`，以匹配 Oracle `TZH:TZM` 掩码。
        let time_bind = |value: DateTime<Utc>| {
            DbValue::String(value.to_rfc3339_opts(SecondsFormat::Millis, false))
        };
        let mut search = String::new();
        for (predicate, key, value) in [
            (
                &sql.keyword,
                "search_keyword",
                self.keyword.clone().map(DbValue::String),
            ),
            (sender, "search_sender", self.sender_id.map(DbValue::I64)),
            (&sql.start, "search_start", self.start_at.map(time_bind)),
            (&sql.end, "search_end", self.end_at.map(time_bind)),
        ] {
            if let Some(value) = value {
                search.push(' ');
                search.push_str(&predicate.replace("{message}", alias));
                binds.insert(key.to_owned(), value);
            }
        }
        search
    }
}

/// 构造统一的字段级 400 错误。
fn invalid(field: &str) -> ApiError {
    ApiError::bad_request(format!("{field} 参数错误"))
}

/// 解析并规范化搜索时间边界：要求完整 RFC3339（第 11 位为 `T`/`t`），转为 UTC 后检查年份与闰秒并截断到毫秒。
fn timestamp(raw: &str, field: &str) -> Result<DateTime<Utc>, ApiError> {
    let bad = || invalid(field);
    // 拒绝仅传日期或使用空格替代 `T` 分隔符的非标准格式。
    if !matches!(raw.as_bytes().get(10), Some(b'T' | b't')) {
        return Err(bad());
    }
    let instant = DateTime::parse_from_rfc3339(raw)
        .map_err(|_| bad())?
        .to_utc();
    // Oracle's timestamp mask accepts four-digit civil years and ordinary seconds.
    // 同步过滤转换到 UTC 后跨入公元前/五位年份以及闰秒（纳秒 >= 1e9），防止 Oracle 解析报错。
    if !(1..=9999).contains(&instant.year()) || instant.timestamp_subsec_nanos() >= 1_000_000_000 {
        return Err(bad());
    }
    // 按契约毫秒精度（`.FF3`）向下截断，确保区间比较与数据库绑定值口径一致。
    DateTime::from_timestamp_millis(instant.timestamp_millis()).ok_or_else(bad)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combines_literal_search_with_exact_sender_and_normalized_bounds() {
        let filters = Search::parse("q=+CaT%25_%27+&sender_id=42&start_at=2026-01-01T08:00:00.123456%2B08:00&end_at=2026-01-01T00:00:00.125Z").unwrap();
        for (scope, alias, sender) in [
            (Scope::Channel, "m", "author_id"),
            (Scope::Direct, "dm", "sender_id"),
        ] {
            let mut binds = BindMap::new();
            let predicate = filters.predicates(scope, &mut binds);
            assert!(predicate.contains(&format!(
                "INSTR(LOWER({alias}.content), LOWER(:search_keyword)) > 0"
            )));
            assert!(predicate.contains(&format!("AND {alias}.{sender} = :search_sender")));
            assert!(predicate.contains(&format!("AND {alias}.created_at >=")));
            assert!(predicate.contains(&format!("AND {alias}.created_at <")));
            assert!(!predicate.contains("CaT"));
            assert_eq!(binds["search_keyword"], DbValue::String("CaT%_'".into()));
            assert_eq!(binds["search_sender"], DbValue::I64(42));
            assert_eq!(
                binds["search_start"],
                DbValue::String("2026-01-01T00:00:00.123+00:00".into())
            );
            assert_eq!(
                binds["search_end"],
                DbValue::String("2026-01-01T00:00:00.125+00:00".into())
            );
        }
    }

    #[test]
    fn rejects_invalid_filters_and_equal_millisecond_bounds() {
        for query in [
            "sender_id=0",
            "sender_id=9007199254740992",
            "sender_id=1e2",
            "sender_id=2&sender_id=3",
            "q=a&q=b",
            "start_at=",
            "start_at=2026-01-01",
            "end_at=2026-01-01+00:00:00Z",
            "end_at=2026-01-01T00:00:60Z",
            "start_at=0001-01-01T00:00:00%2B01:00",
            "start_at=2026-01-01T00:00:00.123001Z&end_at=2026-01-01T00:00:00.123999Z",
            "start_at=2026-01-01T00:00:01Z&end_at=2026-01-01T00:00:00Z",
        ] {
            assert!(Search::parse(query).is_err(), "{query}");
        }
        assert!(Search::parse(&format!("q={}", "é".repeat(201))).is_err());
        assert!(Search::parse("q=+%EF%BB%BF+").unwrap().is_empty());
        assert!(
            !Search::parse("end_at=2026-01-01T00:00:00Z")
                .unwrap()
                .is_empty()
        );
    }
}
