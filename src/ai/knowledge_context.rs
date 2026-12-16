//! Bounded, untrusted conversation context for knowledge generation.
// 知识问答多轮上下文有界裁剪与依赖提取模块。
// 先对历史消息列表执行全量严格校验（序号递增、角色白名单、助手消息引用与依赖合法性），
// 再从最新用户提问向前逆序累积连续最近历史，受序列化字节上限 `max_bytes` 与去重源上限 `max_sources` 双重约束；
// 上游由 `knowledge_service` 调用，产出的 `Context.snapshot` 会随新回答原子落盘供审计与后续复核。
use super::knowledge_source::{self, Candidate};
use serde_json::{Value, json};
use std::collections::HashMap;

/// 上下文筛选错误分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContextError {
    /// 历史消息格式非法、序号不递增、引用契约违背，或历史中同一源出现相互冲突的版本。
    Invalid,
    /// 即使不携带任何历史消息，仅当前提问本身序列化后已超过 `max_bytes` 预算。
    TooLarge,
}

/// 裁剪并规整后的知识问答上下文。
#[derive(Debug, Clone, PartialEq)]
pub struct Context {
    /// 末条用户消息提取的当前提问正文。
    pub question: String,
    /// 送入模型提示词的精简历史消息列表（仅含 `role` 与 `content`，按时间正序）。
    pub history: Vec<Value>,
    /// 被纳入历史所依赖的去重源列表（后续须重新校验当前有效性）。
    pub sources: Vec<Candidate>,
    /// 实际保留的连续后缀原始规整消息快照（含当前提问及助手引用/依赖），用于落盘留痕。
    pub snapshot: Vec<Value>,
}

/// Validate all supplied messages, then retain a contiguous recent suffix within both limits.
/// 校验全部输入消息的格式与引用契约，随后在 `max_bytes` 与 `max_sources` 双重预算内保留最近一段连续历史。
pub fn select(
    messages: &[Value],
    max_bytes: usize,
    max_sources: usize,
) -> Result<Context, ContextError> {
    if messages.is_empty() || messages.len() > 50 || max_sources > 20 {
        return Err(ContextError::Invalid);
    }
    let mut previous = 0;
    let mut normalized = Vec::with_capacity(messages.len());
    // 第一阶段：全量验证并规整每条历史消息，确保未进入裁剪窗口的损坏历史也不会被静默忽略。
    for message in messages {
        let seq = message
            .get("sequence_no")
            .and_then(Value::as_i64)
            .filter(|n| *n > previous && *n <= 9_999_999_999)
            .ok_or(ContextError::Invalid)?;
        previous = seq;
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "user" | "assistant"))
            .ok_or(ContextError::Invalid)?;
        let content = message
            .get("content")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(ContextError::Invalid)?;
        let mut item = json!({"sequence_no":seq,"role":role,"content":content});
        if role == "assistant" {
            // 知识会话中的每条助手回复都必须附带 1..=20 条有效引用。
            let citations = message
                .get("citations")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty() && a.len() <= 20)
                .ok_or(ContextError::Invalid)?;
            let mut refs = Vec::new();
            let mut clean = Vec::new();
            for citation in citations {
                // 群组知识文档引用拥有独立的 `(group_id, revision)` 结构，直接按 `Candidate` 反序列化。
                if citation["kind"] == super::knowledge_document::KIND {
                    let reference = serde_json::from_value(citation.clone())
                        .map_err(|_| ContextError::Invalid)?;
                    refs.push(reference);
                    clean.push(citation.clone());
                    continue;
                }
                let kind = citation
                    .get("kind")
                    .and_then(Value::as_str)
                    .ok_or(ContextError::Invalid)?;
                let id = citation
                    .get("id")
                    .and_then(Value::as_i64)
                    .ok_or(ContextError::Invalid)?;
                let version = citation
                    .get("version")
                    .and_then(Value::as_str)
                    .ok_or(ContextError::Invalid)?;
                // `terms` 类型严禁携带 `post_id`，其他帖子/评论类型必须携带有效 `post_id`。
                let post_id = if kind == "terms" {
                    if citation.get("post_id").is_some() {
                        return Err(ContextError::Invalid);
                    }
                    None
                } else {
                    let n = citation
                        .get("post_id")
                        .and_then(Value::as_i64)
                        .filter(|n| (1..=999_999_999_999_999).contains(n))
                        .ok_or(ContextError::Invalid)?;
                    Some(n)
                };
                let group_id = citation
                    .get("group_id")
                    .map(|value| {
                        value
                            .as_i64()
                            .filter(|n| *n > 0)
                            .ok_or(ContextError::Invalid)
                    })
                    .transpose()?;
                if !knowledge_source::valid_location(
                    kind,
                    id,
                    post_id.unwrap_or(0),
                    group_id.unwrap_or(0),
                ) {
                    return Err(ContextError::Invalid);
                }
                refs.push(Candidate {
                    document: None,
                    kind: kind.into(),
                    id,
                    version: version.into(),
                });
                let mut entry = json!({"kind":kind,"id":id,"version":version});
                if let Some(post_id) = post_id {
                    entry["post_id"] = json!(post_id)
                }
                if let Some(group_id) = group_id {
                    entry["group_id"] = json!(group_id);
                }
                clean.push(entry);
            }
            knowledge_source::validate(1, &refs).map_err(|_| ContextError::Invalid)?;
            item["citations"] = Value::Array(clean);
            // 若助手消息带有全量依赖列表（含未直接展示的源），核验其合法且覆盖全部可见 `citations`。
            if let Some(value) = message.get("knowledge_dependencies") {
                let dependencies: Vec<Candidate> =
                    serde_json::from_value(value.clone()).map_err(|_| ContextError::Invalid)?;
                super::knowledge_history::validate_dependencies(&dependencies, &refs)
                    .map_err(|_| ContextError::Invalid)?;
                item["knowledge_dependencies"] = value.clone();
            }
        } else if message.get("citations").is_some()
            || message.get("knowledge_dependencies").is_some()
        {
            // 用户消息不允许伪造携带引用或依赖元数据。
            return Err(ContextError::Invalid);
        }
        normalized.push(item);
    }
    // 末条消息必须是当前待回答的用户提问。
    let last = normalized.last().ok_or(ContextError::Invalid)?;
    if last["role"] != "user" {
        return Err(ContextError::Invalid);
    }
    let question = last["content"]
        .as_str()
        .ok_or(ContextError::Invalid)?
        .to_owned();
    let mut history = Vec::new();
    let size = |h: &Vec<Value>| {
        serde_json::to_vec(&json!({"question":question,"history":h}))
            .map(|b| b.len())
            .map_err(|_| ContextError::Invalid)
    };
    if size(&history)? > max_bytes {
        return Err(ContextError::TooLarge);
    }
    let mut sources = Vec::new();
    let mut versions = HashMap::new();
    let mut first = normalized.len() - 1;
    // 第二阶段：从最新一条历史开始逆向贪心纳入，保证保留的是连续后缀且不突破字节和去重源上限。
    for i in (0..first).rev() {
        let msg = &normalized[i];
        let mut next = history.clone();
        next.insert(0, json!({"role":msg["role"],"content":msg["content"]}));
        if size(&next)? > max_bytes {
            break;
        }
        let mut new = Vec::new();
        // 优先提取完整依赖 `knowledge_dependencies`（若无则回退到 `citations`）用于版本一致性复核。
        if let Some(citations) = msg
            .get("knowledge_dependencies")
            .or_else(|| msg.get("citations"))
            .and_then(Value::as_array)
        {
            for c in citations {
                let r: Candidate = if c["kind"] == super::knowledge_document::KIND {
                    serde_json::from_value(c.clone()).map_err(|_| ContextError::Invalid)?
                } else {
                    Candidate {
                        document: None,
                        kind: c["kind"].as_str().unwrap_or_default().to_owned(),
                        id: c["id"].as_i64().unwrap_or_default(),
                        version: c["version"].as_str().unwrap_or_default().to_owned(),
                    }
                };
                let key = (r.kind.clone(), r.id);
                // 若同一来源在历史消息中出现不一致的版本指纹，直接按 fail-closed 报错拒绝继续拼接上下文。
                if let Some(version) = versions.get(&key) {
                    if version != &r {
                        return Err(ContextError::Invalid);
                    };
                    continue;
                }
                new.push(r);
            }
        }
        // 新增去重源会突破上限时停止向前延伸，截断更早的历史。
        if sources.len() + new.len() > max_sources {
            break;
        }
        for r in new {
            versions.insert((r.kind.clone(), r.id), r.clone());
            sources.push(r)
        }
        history = next;
        first = i;
    }
    Ok(Context {
        question,
        history,
        sources,
        snapshot: normalized[first..].to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn selects_recent_history_and_copies_its_sources() {
        let version = "a".repeat(64);
        let messages = vec![
            json!({"sequence_no":1,"role":"user","content":"之前的问题"}),
            json!({"sequence_no":2,"role":"assistant","content":"之前的回答","citations":[{"kind":"post","id":1,"version":version,"post_id":1}]}),
            json!({"sequence_no":3,"role":"user","content":"新的问题"}),
        ];
        let result = select(&messages, 10000, 20).unwrap();
        assert_eq!(result.question, "新的问题");
        assert_eq!(
            result.history,
            vec![
                json!({"role":"user","content":"之前的问题"}),
                json!({"role":"assistant","content":"之前的回答"})
            ]
        );
        assert_eq!(result.sources.len(), 1);
        assert_eq!(result.snapshot, messages);
    }
    #[test]
    fn terms_history_never_accepts_post_id() {
        let terms = json!({"kind":"terms","id":3,"version":"b".repeat(64)});
        let mut messages = vec![
            json!({"sequence_no":1,"role":"assistant","content":"old","citations":[terms]}),
            json!({"sequence_no":2,"role":"user","content":"q"}),
        ];
        assert_eq!(
            select(&messages, 10000, 20).unwrap().sources[0].kind,
            "terms"
        );
        messages[0]["citations"][0]["post_id"] = json!(3);
        assert_eq!(select(&messages, 10000, 20), Err(ContextError::Invalid));
    }

    #[test]
    fn enforces_bytes_sources_and_fails_closed() {
        let version = "a".repeat(64);
        let mut messages = vec![
            json!({"sequence_no":1,"role":"assistant","content":"older","citations":[{"kind":"post","id":1,"version":version,"post_id":1}]}),
            json!({"sequence_no":2,"role":"user","content":"\"\\猫\u{2028}"}),
        ];
        assert_eq!(select(&messages, 37, 20), Err(ContextError::TooLarge));
        assert_eq!(select(&messages, 38, 20).unwrap().history.len(), 0);
        assert_eq!(select(&messages, 10000, 0).unwrap().history.len(), 0);
        messages[0]["citations"] = json!([]);
        assert_eq!(select(&messages, 10000, 20), Err(ContextError::Invalid));
    }

    #[test]
    fn rejects_conflicting_versions_and_trims_oldest_for_source_limit() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let mut messages = vec![
            json!({"sequence_no":1,"role":"assistant","content":"old","citations":[{"kind":"post","id":1,"version":a,"post_id":1}]}),
            json!({"sequence_no":2,"role":"assistant","content":"recent","citations":[{"kind":"post","id":1,"version":b,"post_id":1}]}),
            json!({"sequence_no":3,"role":"user","content":"question"}),
        ];
        assert_eq!(select(&messages, 10000, 20), Err(ContextError::Invalid));
        messages[0]["citations"][0]["kind"] = json!("comment");
        messages[0]["citations"][0]["id"] = json!(2);
        let result = select(&messages, 10000, 1).unwrap();
        assert_eq!(result.history.len(), 1);
        assert_eq!(result.snapshot[0]["sequence_no"], 2);
    }
}
