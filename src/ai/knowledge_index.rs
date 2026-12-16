// 内部知识检索索引服务（HTTP）客户端与响应防御性校验模块。
// 支持公开/群组范围检索（`discover`/`discover_scoped`）以及受保护群组知识文档专用检索（`discover_documents`）。
// 关键不变量：索引服务仅作为不可信候选召回层，只接收源标识与分片号而不接受任何正文；
// 强制禁用重定向、限制 8KB 响应体、校验群组回显与整批无重合规，并在可降级故障时返回 `None` 交由上层平滑回落 Oracle 词法搜索。

use std::{sync::OnceLock, time::Duration};

use serde::{Deserialize, Serialize};

use super::{
    knowledge_document::{self, Identity, CAPABILITY, CAPABILITY_HEADER},
    knowledge_source::{self, Candidate, Scope},
    knowledge_turn::{Hit, TurnError},
};

/// 发送给公开/群组内部检索端点的请求载荷。
#[derive(Serialize)]
struct SearchRequest<'a> {
    query: &'a str,
    limit: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    group_id: Option<i64>,
}

/// 公开/群组内部检索端点返回的候选列表载荷（禁止未知字段）。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchResponse {
    version: u8,
    #[serde(default, deserialize_with = "present_group_id")]
    group_id: Option<i64>,
    candidates: Vec<SearchHit>,
}

/// 单条常规检索候选命中项（仅含引用标识与可选分片序号，拒绝正文注入）。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchHit {
    kind: String,
    id: i64,
    version: String,
    #[serde(default, deserialize_with = "present_chunk")]
    chunk: Option<usize>,
}

/// 发送给受保护群组知识文档检索端点的请求载荷。
#[derive(Serialize)]
struct DocumentSearch<'a> {
    query: &'a str,
    limit: usize,
    group_id: i64,
    viewer_id: i64,
}

/// 受保护群组知识文档检索响应（必须回显版本号、能力标识与目标 `group_id`）。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DocumentResponse {
    version: u8,
    capability: String,
    group_id: i64,
    candidates: Vec<DocumentHit>,
}

/// 单条群组知识文档候选命中项（显式携带文档 ID、修订号、内容指纹与分片号）。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DocumentHit {
    kind: String,
    group_id: i64,
    doc_id: i64,
    revision: i64,
    version: String,
    chunk: usize,
}

/// 强制 `chunk` 字段存在时为非负整数，拒绝显式 `null`。
fn present_chunk<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<usize>, D::Error> {
    usize::deserialize(deserializer).map(Some)
}

/// 强制 `group_id` 字段存在时为整数，拒绝显式 `null`。
fn present_group_id<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<i64>, D::Error> {
    i64::deserialize(deserializer).map(Some)
}

/// 懒加载共享 HTTP 客户端：禁用重定向并设置 11 秒硬超时。
fn client() -> Result<&'static reqwest::Client, TurnError> {
    static HTTP: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(11))
            .build()
            .ok()
    })
    .as_ref()
    .ok_or(TurnError::Dependency)
}

#[cfg(test)]
fn index_endpoint(address: &str) -> Result<String, TurnError> {
    search_endpoint(address, Scope::Public)
}

/// 校验检索服务基地址并按知识范围拼接对应内部检索路径；`Scope::Personal` 不允许走外部索引。
fn search_endpoint(address: &str, scope: Scope) -> Result<String, TurnError> {
    if address.len() > 2048 || !super::model_config::valid_url(address) {
        return Err(TurnError::Dependency);
    }
    let path = match scope {
        Scope::Public => "/internal/v1/knowledge/search",
        Scope::Group(_) => "/internal/v1/knowledge/group-search",
        Scope::Personal => return Err(TurnError::InvalidSource),
    };
    Ok(format!("{}{path}", address.trim_end_matches('/')))
}

/// 调用内部索引服务检索公开知识候选。
pub(super) async fn discover(
    address: &str,
    viewer: i64,
    query: &str,
    limit: usize,
) -> Result<Option<Vec<Hit>>, TurnError> {
    discover_scoped(address, viewer, Scope::Public, query, limit).await
}

/// 按公开或群组范围调用内部索引服务；输入合法性校验优先于地址/网络层，可恢复故障按降级开关返回 `Ok(None)`。
pub(super) async fn discover_scoped(
    address: &str,
    viewer: i64,
    scope: Scope,
    query: &str,
    limit: usize,
) -> Result<Option<Vec<Hit>>, TurnError> {
    // 优先校验查询词与分页上限，保证非法入参不会暴露下游依赖配置错误或触发外部请求。
    let query = crate::auth::login::js_trim(query);
    if !(1..=20).contains(&limit)
        || query.is_empty()
        || query.len() > 256
        || query.chars().any(|ch| ch <= '\u{1f}' || ch == '\u{7f}')
    {
        return Err(TurnError::InvalidSource);
    }
    let endpoint = search_endpoint(address, scope)?;
    let group_id = match scope {
        Scope::Group(id) if (1..=9_007_199_254_740_991).contains(&id) => Some(id),
        Scope::Group(_) => return Err(TurnError::InvalidSource),
        _ => None,
    };
    // 校验内部服务间鉴权 Bearer Token 长度（32..=512）且仅含可见 ASCII 字符。
    let token = std::env::var("AI_INDEX_SERVICE_TOKEN").map_err(|_| TurnError::Dependency)?;
    if !(32..=512).contains(&token.len()) || !token.bytes().all(|b| (b'!'..=b'~').contains(&b)) {
        return Err(TurnError::Dependency);
    }
    // 群组检索默认允许故障降级为 Oracle 词法检索；公开检索需显式开启 `AI_KNOWLEDGE_INDEX_FALLBACK=lexical`。
    let lexical_fallback = group_id.is_some()
        || std::env::var("AI_KNOWLEDGE_INDEX_FALLBACK").is_ok_and(|value| value == "lexical");
    let response = client()?
        .post(endpoint)
        .bearer_auth(token)
        .header("x-neko-knowledge-chunks", "1")
        .header("x-neko-knowledge-group-sources", "1")
        .json(&SearchRequest {
            query,
            limit,
            group_id,
        })
        .send()
        .await;
    let mut response = match response {
        Ok(response) => response,
        // 传输超时、建连失败或请求级瞬时错误在开启降级时返回 `Ok(None)` 交由上层词法兜底。
        Err(error)
            if lexical_fallback
                && (error.is_timeout() || error.is_connect() || error.is_request()) =>
        {
            return Ok(None);
        }
        Err(_) => return Err(TurnError::Dependency),
    };
    if response.status() != reqwest::StatusCode::OK {
        if lexical_fallback && matches!(response.status().as_u16(), 429 | 502 | 503 | 504) {
            return Ok(None);
        }
        return Err(TurnError::Dependency);
    }
    // 流式读取并严格限制响应体不超过 8 KiB，防止异常响应撑爆内存。
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| TurnError::Dependency)? {
        if chunk.len() > 8192 - body.len() {
            return Err(TurnError::Dependency);
        }
        body.extend_from_slice(&chunk);
    }
    parse_response(&body, viewer, scope, group_id, limit).map(Some)
}

/// The caller must first prove the active session, group membership and model approval.
/// 调用受保护群组知识文档专用索引检索：使用禁用代理的直连客户端，任意配置/网络/契约异常均返回 `None` 平滑回落词法搜索。
pub(super) async fn discover_documents(
    viewer_id: i64,
    group_id: i64,
    query: &str,
    limit: usize,
) -> Option<Vec<Hit>> {
    let query = knowledge_source::search_term(query).ok()?;
    if !(1..=20).contains(&limit)
        || !super::group_docs_store::id_value(viewer_id)
        || !super::group_docs_store::id_value(group_id)
    {
        return None;
    }
    let address = std::env::var("AI_KNOWLEDGE_INDEX_URL").ok()?;
    let endpoint = search_endpoint(&address, Scope::Group(group_id)).ok()?;
    let token = std::env::var("AI_INDEX_SERVICE_TOKEN").ok()?;
    if !(32..=512).contains(&token.len()) || !token.bytes().all(|b| (b'!'..=b'~').contains(&b)) {
        return None;
    }
    // 文档检索强制 `no_proxy()` 直连内部服务且禁用重定向，降低凭据与群组查询泄露风险。
    static DIRECT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    let client = DIRECT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(11))
            .build()
            .ok()
    }).as_ref()?;
    let mut response = client.post(endpoint)
        .bearer_auth(token)
        .header(CAPABILITY_HEADER, CAPABILITY)
        .json(&DocumentSearch { query, limit, group_id, viewer_id })
        .send().await.ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > 8192 - body.len() {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    parse_document_response(&body, viewer_id, group_id, limit)
}

/// 严格校验文档索引响应：任一条候选的类型、群组 ID、分片上限（<=102）或整批去重校验失败即整批拒收。
fn parse_document_response(body: &[u8], viewer: i64, group: i64, limit: usize) -> Option<Vec<Hit>> {
    let response: DocumentResponse = serde_json::from_slice(body).ok()?;
    if response.version != 1 || response.capability != CAPABILITY
        || response.group_id != group || response.candidates.len() > limit
    {
        return None;
    }
    let mut refs = Vec::with_capacity(response.candidates.len());
    let mut chunks = Vec::with_capacity(refs.capacity());
    for hit in response.candidates {
        if hit.kind != knowledge_document::KIND || hit.group_id != group || hit.chunk > 102 {
            return None;
        }
        refs.push(Candidate {
            kind: hit.kind,
            id: hit.doc_id,
            version: hit.version,
            document: Some(Identity { group_id: hit.group_id, revision: hit.revision }),
        });
        chunks.push(hit.chunk);
    }
    knowledge_source::validate(viewer, &refs).ok()?;
    Some(refs.into_iter().zip(chunks).map(|(source, chunk)| Hit {
        source, chunk: Some(chunk), indexed: true,
    }).collect())
}

/// 校验公开/群组常规检索响应：核对版本、群组回显、禁止混入知识文档类型、分片范围及整批源格式合法性。
fn parse_response(
    body: &[u8],
    viewer: i64,
    scope: Scope,
    group_id: Option<i64>,
    limit: usize,
) -> Result<Vec<Hit>, TurnError> {
    let result: SearchResponse = serde_json::from_slice(body).map_err(|_| TurnError::Dependency)?;
    if result.version != 1
        || result.group_id != group_id
        || result.candidates.len() > limit
        || result
            .candidates
            .iter()
            .any(|hit| hit.kind == super::knowledge_document::KIND || !scope.allows_kind(&hit.kind) || hit.chunk.is_some_and(|chunk| chunk > 102))
    {
        return Err(TurnError::Dependency);
    }
    let hits: Vec<_> = result
        .candidates
        .into_iter()
        .map(|hit| Hit {
            source: Candidate {
                document: None,
                kind: hit.kind,
                id: hit.id,
                version: hit.version,
            },
            chunk: hit.chunk,
            indexed: true,
        })
        .collect();
    let refs: Vec<_> = hits.iter().map(|hit| hit.source.clone()).collect();
    knowledge_source::validate(viewer, &refs).map_err(|_| TurnError::Dependency)?;
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::{Candidate, SearchResponse, TurnError, discover, index_endpoint, knowledge_source};

    #[test]
    fn document_index_rejects_the_whole_batch_for_a_bad_reference() {
        use serde_json::{json, Value};

        let good = json!({"kind":"group_knowledge_doc","group_id":42,"doc_id":7,"revision":2,
            "version":"94745c12e89bda5c484cca94b22b003bd8ace3e649f0ebda0b4ea1902d7a59f3",
            "chunk":0});
        let response = |refs: Vec<Value>, capability: &str| {
            let bytes = serde_json::to_vec(&json!({
                "version":1,"capability":capability,"group_id":42,"candidates":refs,
            })).unwrap();
            super::parse_document_response(&bytes, 93, 42, 10)
        };
        let hits = response(vec![good.clone()], super::CAPABILITY).unwrap();
        assert_eq!(hits[0].source.document.unwrap().revision, 2);
        assert_eq!(hits[0].chunk, Some(0));
        assert!(response(vec![good.clone()], "legacy").is_none());
        assert!(response(vec![good.clone(), good.clone()], super::CAPABILITY).is_none());
        for (field, value) in [
            ("group_id", json!(43)),
            ("kind", json!("group_post")),
            ("chunk", json!(103)),
            ("content", json!("untrusted indexed body")),
        ] {
            let mut invalid = good.clone();
            invalid[field] = value;
            assert!(response(vec![good.clone(), invalid], super::CAPABILITY).is_none());
        }
    }

    #[test]
    fn group_index_requires_matching_echo_and_only_group_sources() {
        use super::{Scope, SearchRequest, parse_response, search_endpoint};
        use serde_json::json;

        let group_id = 9_007_199_254_740_991;
        let scope = Scope::Group(group_id);
        assert_eq!(
            search_endpoint("http://localhost/", scope).unwrap(),
            "http://localhost/internal/v1/knowledge/group-search"
        );
        let request = SearchRequest {
            query: "term",
            limit: 2,
            group_id: Some(group_id),
        };
        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({"query":"term","limit":2,"group_id":group_id})
        );
        for (echo, kind, accepted) in [
            (group_id, "group_post", true),
            (7, "group_post", false),
            (group_id, "post", false),
        ] {
            let response = json!({"version":1,"group_id":echo,"candidates":[{"kind":kind,"id":4,"version":"a".repeat(64)}]});
            assert_eq!(
                parse_response(
                    response.to_string().as_bytes(),
                    42,
                    scope,
                    Some(group_id),
                    2
                )
                .is_ok(),
                accepted
            );
        }
    }

    #[test]
    fn shared_group_response_keeps_version_and_chunk_for_revalidation() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/ai-knowledge-index-fallback.json"
        ))
        .unwrap();
        let item = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["expect"] == "group")
            .unwrap();
        let result: SearchResponse = serde_json::from_str(item["body"].as_str().unwrap()).unwrap();
        assert_eq!(result.version, 1);
        let [hit] = result.candidates.as_slice() else {
            panic!("expected a group hit")
        };
        assert_eq!(
            (hit.kind.as_str(), hit.id, hit.chunk),
            ("group_comment", 21, Some(2))
        );
        let reference = Candidate {
            document: None,
            kind: hit.kind.clone(),
            id: hit.id,
            version: hit.version.clone(),
        };
        assert!(knowledge_source::validate(42, &[reference]).is_ok());
    }

    #[tokio::test]
    async fn shared_invalid_search_inputs_are_rejected_before_transport() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/ai-knowledge-index-fallback.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            if case["query"].is_null() && case["limit"].is_null() {
                continue;
            }
            let query = case["query"].as_str().unwrap_or("cats");
            let limit = case["limit"].as_u64().unwrap_or(20) as usize;
            // The malformed address would produce a dependency error if checked first.
            assert!(
                matches!(
                    discover("invalid", 42, query, limit).await,
                    Err(TurnError::InvalidSource)
                ),
                "did not reject {} before transport",
                case["id"]
            );
        }
    }

    #[test]
    fn shared_malformed_success_responses_are_rejected() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/ai-knowledge-index-fallback.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            if case["status"] != 200 || case["expect"] != "error" {
                continue;
            }
            let body = case["body"].as_str().unwrap();
            assert!(
                serde_json::from_str::<SearchResponse>(body).is_err(),
                "accepted {}",
                case["id"]
            );
        }
    }

    #[test]
    fn shared_index_address_vectors() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/ai-knowledge-index-fallback.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let Some(address) = case["address"].as_str() else {
                continue;
            };
            let endpoint = index_endpoint(address);
            if case["noRequest"] == true {
                assert!(endpoint.is_err(), "accepted {}", case["id"]);
            } else {
                assert_eq!(
                    endpoint.ok().as_deref(),
                    Some("http://[::1]:3818/retrieval/internal/v1/knowledge/search")
                );
            }
        }
    }
}
