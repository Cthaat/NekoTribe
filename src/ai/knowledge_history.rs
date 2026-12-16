//! Versioned knowledge answer storage and current-source checks.
// 知识问答助手消息的版本化存储编解码与历史源一致性复核模块。
// 支持 v1（仅记录可见 `sources`）与 v2（同时记录未直接引用但参与上下文推理的全量 `dependencies`，含群组知识文档源）两种封包；
// 还原历史时通过 `hydrate` 回调重查所有依赖源的当前版本，若任意源失效或篡改则返回 `HistoryError::SourceChanged`，且只对外暴露可见引用。
use super::{
    knowledge_citations, knowledge_document,
    knowledge_source::{self, Candidate, Source},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

/// 历史问答记录编码与还原阶段的错误类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HistoryError {
    /// 权限不足。
    Forbidden,
    /// 存储封包结构、版本或引用/依赖契约非法。
    Invalid,
    /// 历史所依赖的任一知识源已删除、权限撤销、内容变更或文档读取开关关闭。
    SourceChanged,
    /// 底层数据库查询异常。
    Store,
}
/// 对外展示给客户端的单条已验证知识引用，按类型动态序列化不同位置字段。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Citation {
    pub kind: String,
    pub id: i64,
    pub version: String,
    pub post_id: i64,
    pub group_id: i64,
    pub revision: Option<i64>,
}
impl Serialize for Citation {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        // 带有 `revision` 的群组知识文档引用委托给 `Candidate` 输出规范文档引用格式。
        if let Some(revision) = self.revision {
            return Candidate {
                kind: self.kind.clone(),
                id: self.id,
                version: self.version.clone(),
                document: Some(knowledge_document::Identity { group_id: self.group_id, revision }),
            }.serialize(serializer);
        }
        let mut wire = serializer.serialize_struct("KnowledgeCitation", 3
            + (self.post_id != 0) as usize + (self.group_id != 0) as usize)?;
        wire.serialize_field("kind", &self.kind)?;
        wire.serialize_field("id", &self.id)?;
        wire.serialize_field("version", &self.version)?;
        if self.post_id != 0 {
            wire.serialize_field("post_id", &self.post_id)?;
        }
        if self.group_id != 0 {
            wire.serialize_field("group_id", &self.group_id)?;
        }
        wire.end()
    }
}
/// 历史消息通过实时复核后还原出的问答正文、引用与可选全量依赖。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    pub answer: Option<String>,
    pub sources: Vec<Candidate>,
    pub dependencies: Option<Vec<Candidate>>,
    pub citations: Vec<Citation>,
}
/// 将普通知识问答（无独立隐藏依赖）编码为 v1 存储封包字符串。
pub fn encode(answer: &str, sources: &[Candidate]) -> Result<String, HistoryError> {
    encode_with_dependencies(answer, sources, None)
}

/// 将知识问答编码为 v1 或 v2（含 `dependencies`）JSON 字符串，强制 64KB 载荷上限及文档源必须使用 v2 的不变量。
pub(crate) fn encode_with_dependencies(
    answer: &str,
    sources: &[Candidate],
    dependencies: Option<&[Candidate]>,
) -> Result<String, HistoryError> {
    if sources.is_empty()
        || knowledge_source::validate(1, sources).is_err()
        || crate::auth::login::js_trim(answer).is_empty()
        || answer.len() > 65536
    {
        return Err(HistoryError::Invalid);
    }
    let value = if let Some(dependencies) = dependencies {
        validate_dependencies(dependencies, sources)?;
        json!({"version":2,"answer":answer,"sources":sources,"dependencies":dependencies})
    } else {
        // 群组知识文档引用必须记录完整依赖，严禁以 v1 格式落盘。
        if sources.iter().any(|reference| reference.document.is_some()) {
            return Err(HistoryError::Invalid);
        }
        json!({"version":1,"answer":answer,"sources":sources})
    };
    let encoded = serde_json::to_string(&value).map_err(|_| HistoryError::Invalid)?;
    if encoded.len() > 65536 {
        return Err(HistoryError::Invalid);
    }
    Ok(encoded)
}

/// 校验依赖列表非空合规，且所有对外展示的 `sources` 必须是 `dependencies` 的子集。
pub(crate) fn validate_dependencies(
    dependencies: &[Candidate],
    sources: &[Candidate],
) -> Result<(), HistoryError> {
    if dependencies.is_empty()
        || knowledge_source::validate(1, dependencies).is_err()
        || sources.iter().any(|source| !dependencies.contains(source))
    {
        return Err(HistoryError::Invalid);
    }
    Ok(())
}

/// 快速探测已编码的历史 JSON 中是否引用或依赖了群组知识文档，供读取门控判断是否需要文档会话权限。
pub(super) fn is_document_history(encoded: &str) -> bool {
    serde_json::from_str::<Value>(encoded).is_ok_and(|body| {
        ["sources", "dependencies"].iter().any(|field| {
            body[*field].as_array().is_some_and(|refs| {
                refs.iter().any(|reference| reference["kind"] == knowledge_document::KIND)
            })
        })
    })
}

/// 解码历史知识回答封包，并通过 `hydrate` 回调重查全部依赖源的实时版本；校验通过后仅暴露可见引用。
pub fn restore(
    encoded: &str,
    hydrate: impl FnOnce(&[Candidate]) -> Result<Vec<Source>, HistoryError>,
) -> Result<Restored, HistoryError> {
    if encoded.len() > 65536 {
        return Err(HistoryError::Invalid);
    }
    let value: Value = serde_json::from_str(encoded).map_err(|_| HistoryError::Invalid)?;
    let body = value.as_object().ok_or(HistoryError::Invalid)?;
    let version = body.get("version").and_then(Value::as_f64);
    // 严格核对封包版本号与字段个数：v1 仅 3 键，v2 必含 `dependencies` 共 4 键。
    let dependencies = match version {
        Some(1.0) if body.len() == 3 => None,
        Some(2.0) if body.len() == 4 => Some(decode_references(body.get("dependencies"))?),
        _ => return Err(HistoryError::Invalid),
    };
    let answer = body
        .get("answer")
        .and_then(Value::as_str)
        .ok_or(HistoryError::Invalid)?;
    let candidates = decode_references(body.get("sources"))?;
    // 复用编号模式引用校验器统一核对回答非空长度及全部引用去重合法。
    let answer = knowledge_citations::parse_with_mode(
        &json!({"answer":answer,"citations":(1..=candidates.len()).collect::<Vec<_>>()}).to_string(),
        &candidates,
        true,
    )
    .map_err(|_| HistoryError::Invalid)?;
    if let Some(ref dependencies) = dependencies {
        validate_dependencies(dependencies, &answer.sources)?;
    }
    // 复核范围优先覆盖完整 `dependencies`（含未直接展示给前端的历史依赖源）。
    let refs = dependencies.as_deref().unwrap_or(&answer.sources);
    let uses_documents = refs.iter().any(|reference| reference.document.is_some());
    if uses_documents && version != Some(2.0) {
        return Err(HistoryError::Invalid);
    }
    if uses_documents && !knowledge_document::read_enabled() {
        return Err(HistoryError::SourceChanged);
    }
    let rows = hydrate(refs)?;
    if rows.len() != refs.len() {
        return Err(HistoryError::SourceChanged);
    }
    // 逐一比对回查得到的每条实时源与原始依赖的版本指纹、唯一性及定位字段。
    let expected = refs
        .iter()
        .map(|s| ((s.kind.as_str(), s.id), s))
        .collect::<std::collections::HashMap<_, _>>();
    let mut seen = HashSet::new();
    for row in &rows {
        let key = (row.kind.as_str(), row.id);
        if expected.get(&key).copied() != Some(&row.reference())
            || !seen.insert(key)
            || !knowledge_source::valid_location(&row.kind, row.id, row.post_id, row.group_id)
        {
            return Err(HistoryError::SourceChanged);
        }
    }
    // 仅从可见 `answer.sources` 构造对外 `citations`，避免将未直接引用的隐藏依赖泄露给前端。
    let citations = answer
        .sources
        .iter()
        .map(|reference| {
            let row = rows
                .iter()
                .find(|row| row.reference() == *reference)
                .ok_or(HistoryError::SourceChanged)?;
            Ok(Citation {
                revision: row.revision,
                kind: reference.kind.clone(),
                id: reference.id,
                version: reference.version.clone(),
                post_id: row.post_id,
                group_id: row.group_id,
            })
        })
        .collect::<Result<Vec<_>, HistoryError>>()?;
    Ok(Restored {
        answer: answer.answer,
        sources: answer.sources,
        dependencies,
        citations,
    })
}

/// 解码并校验 1..=20 条知识引用数组（自动分流群组文档引用与标准三元组引用）。
fn decode_references(value: Option<&Value>) -> Result<Vec<Candidate>, HistoryError> {
    let raw = value
        .and_then(Value::as_array)
        .filter(|s| !s.is_empty() && s.len() <= 20)
        .ok_or(HistoryError::Invalid)?;
    let mut candidates = Vec::with_capacity(raw.len());
    for value in raw {
        if value.get("kind").and_then(Value::as_str) == Some(knowledge_document::KIND) {
            candidates.push(serde_json::from_value(value.clone()).map_err(|_| HistoryError::Invalid)?);
            continue;
        }
        let item = value
            .as_object()
            .filter(|o| o.len() == 3)
            .ok_or(HistoryError::Invalid)?;
        let kind = item
            .get("kind")
            .and_then(Value::as_str)
            .ok_or(HistoryError::Invalid)?;
        let id = item
            .get("id")
            .and_then(Value::as_f64)
            .filter(|n| *n >= 1.0 && *n <= 999_999_999_999_999.0 && n.fract() == 0.0)
            .ok_or(HistoryError::Invalid)? as i64;
        let version = item
            .get("version")
            .and_then(Value::as_str)
            .ok_or(HistoryError::Invalid)?;
        candidates.push(Candidate {
            document: None,
            kind: kind.into(),
            id,
            version: version.into(),
        });
    }
    knowledge_source::validate(1, &candidates).map_err(|_| HistoryError::Invalid)?;
    Ok(candidates)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_history_rechecks_uncited_dependencies_without_exposing_them() {
        let sources: Vec<_> = (1..=2)
            .map(|id| Source {
                revision: None,
                kind: "group_post".into(),
                id,
                post_id: id,
                group_id: 9_007_199_254_740_991,
                content: "live".into(),
                version: "a".repeat(64),
            })
            .collect();
        let dependencies: Vec<_> = sources
            .iter()
            .map(|source| Candidate {
                document: None,
                kind: source.kind.clone(),
                id: source.id,
                version: source.version.clone(),
            })
            .collect();
        let citations = &dependencies[..1];
        let encoded = encode_with_dependencies("answer", citations, Some(&dependencies)).unwrap();
        let envelope: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(
            envelope,
            json!({"version":2,"answer":"answer","sources":citations,"dependencies":dependencies})
        );
        let result = restore(&encoded, |refs| {
            assert_eq!(refs, dependencies);
            Ok(sources.clone())
        })
        .unwrap();
        assert_eq!(result.sources, citations);
        assert_eq!(result.citations.len(), 1);
        assert_eq!(result.citations[0].group_id, 9_007_199_254_740_991);
        assert_eq!(
            result.dependencies.as_deref(),
            Some(dependencies.as_slice())
        );
        assert_eq!(
            restore(&encoded, |_| Ok(vec![sources[0].clone()])),
            Err(HistoryError::SourceChanged)
        );
        assert_eq!(
            encode_with_dependencies("answer", citations, Some(&dependencies[1..])),
            Err(HistoryError::Invalid)
        );
    }
}
