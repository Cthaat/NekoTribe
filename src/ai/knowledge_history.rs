//! Versioned knowledge answer storage and current-source checks.
use super::{
    knowledge_citations, knowledge_document,
    knowledge_source::{self, Candidate, Source},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HistoryError {
    Forbidden,
    Invalid,
    SourceChanged,
    Store,
}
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    pub answer: Option<String>,
    pub sources: Vec<Candidate>,
    pub dependencies: Option<Vec<Candidate>>,
    pub citations: Vec<Citation>,
}
pub fn encode(answer: &str, sources: &[Candidate]) -> Result<String, HistoryError> {
    encode_with_dependencies(answer, sources, None)
}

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

pub(super) fn is_document_history(encoded: &str) -> bool {
    serde_json::from_str::<Value>(encoded).is_ok_and(|body| {
        ["sources", "dependencies"].iter().any(|field| {
            body[*field].as_array().is_some_and(|refs| {
                refs.iter().any(|reference| reference["kind"] == knowledge_document::KIND)
            })
        })
    })
}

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
    let answer = knowledge_citations::parse_with_mode(
        &json!({"answer":answer,"citations":(1..=candidates.len()).collect::<Vec<_>>()}).to_string(),
        &candidates,
        true,
    )
    .map_err(|_| HistoryError::Invalid)?;
    if let Some(ref dependencies) = dependencies {
        validate_dependencies(dependencies, &answer.sources)?;
    }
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
