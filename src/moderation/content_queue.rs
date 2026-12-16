// 内容审核队列（Moderation Content Queue）模块。
// 提供审核员按状态、优先级、举报原因、关键词、时间范围与排序规则分页检索帖子案件的能力，
// 同时封装案件视图拼装（作者、认领人、媒体附件、关联举报及去重原因集），供 `post_actions` 单帖回读复用，
// 并支持在 `sentiment_signal=1` 时以“二次快照比对”方式无侵入增强情感分析信号。

use crate::{
    ai::{
        conversation_http::ModerationSettings,
        sentiment::{self, SentimentFlow},
    },
    auth::{
        login::js_trim,
        session_list::{SessionPage, session_pagination},
        session_repository::{
            post_media_sql, media_json, public_profile_json, row_number, row_text,
        },
        sessions::{NativeState, SessionRepository},
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        value::DbValue,
    },
    direct_history::query,
    group_content::user,
    media::normalize_attachment_urls,
    moderation::{
        appeals::{authorized, private, server_error},
        reports,
    },
};
use axum::{
    Extension, Json,
    extract::{OriginalUri, State},
    http::HeaderMap,
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::OnceLock,
};

/// 内容审核队列契约配置：定义允许的状态/优先级/时间范围/排序枚举及查询 SQL 模板。
#[derive(Deserialize)]
struct Contract {
    statuses: Vec<String>,
    priorities: Vec<String>,
    dates: Vec<String>,
    sorts: Vec<String>,
    sql: HashMap<String, String>,
}

/// 懒加载并缓存内容审核队列契约 JSON。
fn contract() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-content-queue.json"
        ))
        .expect("valid moderation content queue contract")
    })
}

/// 内容审核队列查询过滤与分页条件。
pub struct Filters {
    pub status: Option<String>,
    pub priority: Option<String>,
    pub reason: Option<String>,
    pub search: Option<String>,
    pub date: String,
    pub sort: String,
    pub page: SessionPage,
    pub storage: StorageUrlPolicy,
}

/// 供情感分析服务推理使用的单帖文本样本。
pub struct SentimentSample {
    pub post_id: i64,
    pub excerpt: String,
}

/// 按给定 `post_id` 列表提取符合推理条件的帖子文本样本。
/// 会自动去重、校验安全整数范围、跳过空白或超过 400 字符的文本，并在达到 `sentiment::max_samples()` 上限时提前停止。
pub(crate) fn sentiment_samples(
    conn: &oracle::Connection,
    viewer: u64,
    ids: &[i64],
) -> Result<Vec<SentimentSample>, DbError> {
    let mut samples = Vec::new();
    let mut seen = HashSet::new();
    for &post_id in ids {
        if !seen.insert(post_id) || !(1..=9_007_199_254_740_991).contains(&post_id) {
            continue;
        }
        let rows = query(
            conn,
            sentiment::queue_post_query(),
            BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer as i64)),
                ("post_id".into(), DbValue::I64(post_id)),
            ]),
        )?;
        let [row] = rows.as_slice() else {
            continue;
        };
        let Some(text) = row.get("EXCERPT").and_then(DbValue::as_str) else {
            continue;
        };
        // 过滤空内容及超长摘要，避免向外部情感模型发送无效或超限负载
        if js_trim(text).is_empty() || text.chars().count() > 400 {
            continue;
        }
        samples.push(SentimentSample {
            post_id,
            excerpt: text.to_owned(),
        });
        if samples.len() == sentiment::max_samples() {
            break;
        }
    }
    Ok(samples)
}

/// 异步调用情感分析客户端，为队列条目就地回填 `sentiment_signal` 字段。
/// 采用“采样 -> 推理 -> 复核快照”两阶段校验：仅当帖子摘要在推理耗时期间未被编辑变更时才写入信号，
/// 任意网络或数据库失败均返回 `None` 静默降级，不影响主审核列表返回。
async fn enrich_sentiment(
    repository: &dyn SessionRepository,
    viewer: u64,
    client: &SentimentFlow,
    items: &mut [Value],
) -> Option<()> {
    let ids = items
        .iter()
        .filter_map(|item| item["post_id"].as_i64())
        .collect();
    let samples = repository
        .moderation_sentiment_samples(viewer, ids)
        .await
        .ok()?;
    let texts: Vec<_> = samples
        .iter()
        .map(|sample| sample.excerpt.as_str())
        .collect();
    let predictions = client.predict(&texts).await?;
    // 推理完成后复查库中最新摘要，丢弃期间内容已发生修改的帖子预测结果，防止陈旧标签误导审核员
    let ids = samples.iter().map(|sample| sample.post_id).collect();
    let current = repository
        .moderation_sentiment_samples(viewer, ids)
        .await
        .ok()?;
    let unchanged: HashMap<_, _> = current
        .iter()
        .map(|sample| (sample.post_id, sample.excerpt.as_str()))
        .collect();
    let signals: HashMap<_, _> = samples
        .iter()
        .zip(predictions)
        .filter_map(|(sample, prediction)| {
            (unchanged.get(&sample.post_id).copied() == Some(sample.excerpt.as_str()))
                .then_some((sample.post_id, prediction))
        })
        .collect();
    for item in items {
        if let Some(signal) = item["post_id"].as_i64().and_then(|id| signals.get(&id)) {
            item["sentiment_signal"] = json!(signal);
        }
    }
    Some(())
}

/// 执行内容审核队列全量分页查询（不限定单个 `post_id`）。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    f: Filters,
) -> Result<(Vec<Value>, i64), DbError> {
    read(conn, viewer, None, f)
}

/// 核心内容案件读取实现：支持列表分页查询与指定 `post_id` 的单案件回读（被 `post_actions` 复用）。
/// 逐条组装作者资料、认领审核员、规范化后的媒体附件、关联举报明细及按字典序去重的举报原因列表。
pub(super) fn read(
    conn: &oracle::Connection,
    viewer: u64,
    post_id: Option<i64>,
    f: Filters,
) -> Result<(Vec<Value>, i64), DbError> {
    let viewer = viewer as i64;
    let spec = contract();
    let rows = query(
        conn,
        &spec.sql["list"],
        BindMap::from([
            (
                "post_id".into(),
                post_id.map(DbValue::I64).unwrap_or(DbValue::Null),
            ),
            ("status".into(), DbValue::from_option_string(f.status)),
            ("reason".into(), DbValue::from_option_string(f.reason)),
            ("priority".into(), DbValue::from_option_string(f.priority)),
            ("q".into(), DbValue::from_option_string(f.search)),
            ("sort".into(), DbValue::String(f.sort)),
            ("date_range".into(), DbValue::String(f.date)),
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("start_row".into(), DbValue::F64(f.page.start)),
            ("end_row".into(), DbValue::F64(f.page.end)),
        ]),
    )?;
    let total = rows
        .first()
        .map(|row| row_number(row, "TOTAL"))
        .unwrap_or(0);
    let mut items = Vec::new();
    // 跳过仅承载 `TOTAL` 的空行，仅对真实案件逐一补全关联子资源
    for row in rows.iter().filter(|row| row_number(row, "CASE_ID") > 0) {
        let post_id = row_number(row, "POST_ID");
        let mut author = public_profile_json(row);
        author["avatar_url"] = f
            .storage
            .normalize_avatar(&row_text(row, "AVATAR_URL"))
            .map_err(|_| DbError::SchemaNotReady)?
            .into();
        // 仅在案件已被某位审核员认领（ASSIGNED_TO > 0）时查询认领人摘要
        let assigned_id = row_number(row, "ASSIGNED_TO");
        let assigned = if assigned_id > 0 {
            user(conn, viewer, assigned_id, &f.storage)?
        } else {
            None
        };
        // 查询帖子关联媒体并按当前存储策略归一化附件 URL
        let media_rows = query(
            conn,
            post_media_sql(),
            BindMap::from([("post_id".into(), DbValue::I64(post_id))]),
        )?;
        let media = media_rows
            .iter()
            .map(|row| {
                let mut item = media_json(row);
                normalize_attachment_urls(&f.storage, &mut item)
                    .map_err(|_| DbError::SchemaNotReady)?;
                Ok(item)
            })
            .collect::<Result<Vec<_>, DbError>>()?;
        // 查询针对该帖子的全部举报，并利用 BTreeSet 聚合稳定有序的去重举报原因集合
        let report_rows = query(
            conn,
            &spec.sql["reports"],
            BindMap::from([
                ("target_type".into(), DbValue::String("post".into())),
                ("target_id".into(), DbValue::I64(post_id)),
            ]),
        )?;
        let reports = report_rows
            .iter()
            .map(|r| reports::map(conn, viewer, r, &f.storage))
            .collect::<Result<Vec<_>, _>>()?;
        let reasons = reports
            .iter()
            .filter_map(|r| r["reason"].as_str())
            .collect::<BTreeSet<_>>();
        items.push(json!({
            "case_id":row_number(row,"CASE_ID"), "post_id":post_id,"content":row_text(row,"CONTENT"),
            "author":author,"assigned_to":assigned,"media":media,
            "report_count":row_number(row,"REPORT_COUNT"),"report_reasons":reasons,"reports":reports,
            "status":row_text(row,"STATUS"),"priority":row_text(row,"PRIORITY"),
            "created_at":row_text(row,"CREATED_AT"),"updated_at":row_text(row,"UPDATED_AT"),"reported_at":row_text(row,"REPORTED_AT"),
            "likes_count":row_number(row,"LIKES_COUNT_POST"),"retweets_count":row_number(row,"RETWEETS_COUNT"),"replies_count":row_number(row,"REPLIES_COUNT")
        }));
    }
    Ok((items, total))
}

/// 内容审核队列列表处理器（`GET /api/v2/moderation/content`）。
/// 解析并规范化多维筛选参数（未知状态回退 `pending`、未知原因回退 `other`），
/// 并在 `sentiment_signal=1` 且情感服务可用时尽力补充情感信号，响应附带 `private, no-store`。
pub(crate) async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    settings: Option<Extension<ModerationSettings>>,
    sentiment: Option<Extension<SentimentFlow>>,
    headers: HeaderMap,
) -> Response {
    private(async {
        let viewer=authorized(&state,&headers,settings).await?;
        let raw=uri.query().unwrap_or_default();
        let url=reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
        // 提取单值非空查询参数：重复出现同一键名时视为无效输入返回 None
        let value=|name:&str|{
            let mut vals=url.query_pairs().filter(|(k,_)| k==name).map(|(_,v)| v);
            vals.next().filter(|v| vals.next().is_none()&&!v.is_empty()).map(|v| v.into_owned())
        };
        let spec=contract();
        let page=session_pagination(raw);
        let filters=Filters{
            status:value("status").filter(|s|s!="all").map(|s| if spec.statuses.contains(&s){s}else{"pending".into()}),
            priority:value("priority").filter(|s|spec.priorities.contains(s)),
            reason:value("reason").filter(|s|s!="all").map(|s|if reports::recognized_reason(&s){s}else{"other".into()}),
            search:value("q").map(|s|js_trim(&s).to_owned()).filter(|s|!s.is_empty()),
            date:value("date_range").filter(|s|spec.dates.contains(s)).unwrap_or_else(||"all".into()),
            sort:value("sort").filter(|s|spec.sorts.contains(s)).unwrap_or_else(||"newest".into()),
            page,storage:state.storage_urls.clone(),
        };
        let (mut data,total)=state.repository.moderation_content(viewer, filters).await.map_err(|_|server_error())?;
        // 仅当客户端显式请求 `sentiment_signal=1` 时才尝试调用情感分析增强，失败静默忽略
        if value("sentiment_signal").as_deref() == Some("1") {
            let client = sentiment.as_ref().map(|Extension(client)| client).or_else(|| sentiment::configured());
            if let Some(client) = client.filter(|client| client.available()) {
                let _ = enrich_sentiment(state.repository.as_ref(), viewer, client, &mut data).await;
            }
        }
        Ok(Json(json!({"code":200,"message":"moderation content listed","data":data,"meta":{
            "page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end<total as f64
        }})))
    }.await)
}
