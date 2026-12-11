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

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Source {
    Direct = 1,
    Channel = 2,
}

impl Source {
    fn parse(value: &str) -> Result<Self, ApiError> {
        match value {
            "direct" => Ok(Self::Direct),
            "channel" => Ok(Self::Channel),
            _ => Err(invalid()),
        }
    }

    fn wire(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Channel => "channel",
        }
    }
}

struct Cursor {
    at: String,
    source: Source,
    id: i64,
}

struct Page {
    filters: Search,
    source: Option<Source>,
    before: Option<Cursor>,
    limit: i64,
}

impl Page {
    fn parse(query: &str) -> Result<Self, ApiError> {
        let mut source = None;
        let mut limit = 20;
        let (mut before_at, mut before_kind, mut before_id) = (None, None, None);
        let mut seen = BTreeSet::new();
        let mut filters = Search::default();
        for pair in query.split('&').filter(|pair| !pair.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let (key, value) = (decode(key)?, decode(value)?);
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
        if limit > 50
            || filters.keyword.is_none()
            || filters
                .start_at
                .zip(filters.end_at)
                .is_some_and(|(start, end)| start >= end)
        {
            return Err(invalid());
        }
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

    fn includes(&self, source: Source) -> bool {
        self.source.is_none_or(|selected| selected == source)
    }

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

fn range_time(raw: &str) -> Result<DateTime<Utc>, ApiError> {
    if !raw.is_ascii() || raw.len() < 20 || !matches!(raw.as_bytes()[10], b'T' | b't') {
        return Err(invalid());
    }
    let suffix = &raw[19..];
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

struct ChannelSettings {
    catalog: Value,
    message_offset: i64,
    membership_offset: i64,
}

struct Settings {
    channel: Option<ChannelSettings>,
    direct_offset: Option<i64>,
}

fn configured_offset(name: &str) -> Option<i64> {
    offset_minutes(&std::env::var(name).ok()?)
}

impl Settings {
    fn load() -> Self {
        let channel = || {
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
const CHANNEL_CANDIDATES: &str = "
, candidates AS (
    SELECT m.message_id,m.author_id AS sender_id,m.channel_id AS source_id,m.content,
      m.created_at-NUMTODSINTERVAL(:offset_minute,'MINUTE') AS created_utc
    FROM readable m
)
";

// This is the same active-participant, bilateral-block and live conversation
// predicate as direct_typing_peer, applied to the entire authorized set.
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

struct Hit {
    source: Source,
    id: i64,
    source_id: i64,
    sender_id: i64,
    content: Option<String>,
    at: String,
}

impl Hit {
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

fn search(
    db: &oracle::Connection,
    settings: &Settings,
    viewer: i64,
    page: Page,
) -> Result<Value, DbError> {
    db.execute("SET TRANSACTION READ ONLY", &[])?;
    let tx = OracleTx::new(db);
    let result: Result<Value, DbError> = (|| {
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
    let rollback = tx.rollback();
    let response = result?;
    rollback?;
    Ok(response)
}

fn invalid() -> ApiError {
    ApiError::bad_request("消息搜索参数错误")
}

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "消息搜索暂不可用")
}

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
