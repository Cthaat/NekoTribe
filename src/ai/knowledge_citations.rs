//! Verify model citation identifiers against sources already checked for this turn.
// 知识问答回答与引用标识校验模块。
// 核对模型输出 JSON 的严格结构（仅含 `answer` 与 `citations` 两键），确保回答非空白且不超过 64KB，
// 并将每条引用逐一映射回当前轮已验证的 `verified` 候选源列表，同时禁止重复引用或捏造来源。
use super::{
    knowledge_source::Candidate,
    knowledge_turn::{TurnError, TurnResult},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// 以结构化三元组模式（`kind`/`id`/`version`）解析并校验模型输出中的引用。
pub fn parse(text: &str, verified: &[Candidate]) -> Result<TurnResult, TurnError> {
    parse_with_mode(text, verified, false)
}

/// 解析模型回答 JSON 并核对引用白名单；`numbered = true` 时按 1-based 编号索引 `verified`，否则校验三元组对象。
pub fn parse_with_mode(text: &str, verified: &[Candidate], numbered: bool) -> Result<TurnResult, TurnError> {
    let fail = || TurnError::InvalidCitations;
    let value: Value = serde_json::from_str(text).map_err(|_| fail())?;
    // 严格要求顶层 JSON 对象仅有 `answer` 和 `citations` 两个字段，拒绝任何多余键。
    let object = value
        .as_object()
        .filter(|o| o.len() == 2)
        .ok_or_else(fail)?;
    let answer = object
        .get("answer")
        .and_then(Value::as_str)
        .filter(|s| !crate::auth::login::js_trim(s).is_empty() && s.len() <= 65536)
        .ok_or_else(fail)?;
    let citations = object
        .get("citations")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= 20)
        .ok_or_else(fail)?;
    // 将当前轮已验证源索引为 `(kind, id, version)` 查找表，防止模型编造或篡改版本哈希。
    let allowed: HashMap<_, _> = verified
        .iter()
        .map(|c| ((c.kind.as_str(), c.id, c.version.as_str()), c))
        .collect();
    let mut seen = HashSet::new();
    let mut sources = Vec::new();
    for citation in citations {
        let source = if numbered {
            // 编号模式（用于知识文档问答或历史记录还原）：接受 1..=verified.len() 的精确整数索引。
            let reference = citation
                .as_f64()
                .filter(|v| *v >= 1.0 && *v <= verified.len() as f64 && v.fract() == 0.0)
                .ok_or_else(fail)? as usize;
            &verified[reference - 1]
        } else {
            // 结构化模式：校验 `{ kind, id, version }` 三元组及其业务边界并查表命中。
            let item = citation
                .as_object()
                .filter(|o| o.len() == 3)
                .ok_or_else(fail)?;
            let kind = item
                .get("kind")
                .and_then(Value::as_str)
                .filter(|v| {
                    matches!(
                        *v,
                        "post" | "comment" | "terms" | "group_post" | "group_comment"
                    )
                })
                .ok_or_else(fail)?;
            let id = item
                .get("id")
                .and_then(Value::as_f64)
                .filter(|v| *v >= 1.0 && *v <= 999_999_999_999_999.0 && v.fract() == 0.0)
                .ok_or_else(fail)? as i64;
            // 平台条款类（`terms`）的文档编号上限固定为 8。
            if kind == "terms" && id > 8 {
                return Err(fail());
            }
            let version = item
                .get("version")
                .and_then(Value::as_str)
                .ok_or_else(fail)?;
            allowed.get(&(kind, id, version)).copied().ok_or_else(fail)?
        };
        // 拒绝在同一回答中重复引用相同的源版本。
        let key = (source.kind.as_str(), source.id, source.version.as_str());
        if !seen.insert(key) {
            return Err(fail());
        }
        sources.push(source.clone());
    }
    Ok(TurnResult {
        answer: Some(answer.to_owned()),
        sources,
    })
}
