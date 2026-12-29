use std::sync::OnceLock;

use serde_json::Value;

use crate::{auth::sessions::SessionStoreError, db::oracle::DbError};

pub(super) fn compose(spec: &mut Value) -> Result<(), SessionStoreError> {
    let Some(selected) = selected()? else {
        return Ok(());
    };
    if spec.get("ledger") != selected.get("ledger") {
        return Err(SessionStoreError);
    }
    let old = spec["migrationChecksums"]
        .as_object()
        .ok_or(SessionStoreError)?;
    let compatible = selected["migrationChecksums"]
        .as_object()
        .ok_or(SessionStoreError)?;
    if !old
        .iter()
        .all(|(id, hash)| compatible.get(id) == Some(hash))
    {
        return Err(SessionStoreError);
    }
    spec["migrationChecksums"] = selected["migrationChecksums"].clone();
    Ok(())
}

// The M5 ledger has its own checksums for the three knowledge migrations.
// Keep the strict recorded-object checks without accepting a mixed ledger.
fn m5_knowledge_catalog() -> Value {
    let mut spec: Value = serde_json::from_str(include_str!(
        "../../contracts/requirements/knowledge-docs-schema-catalog.b21-b22.json"
    ))
    .expect("pinned B2.3 catalog");
    let mut m5: Value = serde_json::from_str(include_str!(
        "../../contracts/requirements/b31-persistence-schema-catalog.json"
    ))
    .expect("pinned M5 catalog");
    spec["migrationChecksums"] = m5["migrationChecksums"].take();
    spec
}

fn selected() -> Result<Option<&'static Value>, SessionStoreError> {
    static STANDARD: OnceLock<Value> = OnceLock::new();
    static MEDIA: OnceLock<Value> = OnceLock::new();
    static M5: OnceLock<Value> = OnceLock::new();

    let Some(scope) = std::env::var_os("NEKOTRIBE_B23_LEDGER_SCOPE") else {
        return Ok(None);
    };
    let (bytes, cache) = match scope.to_str() {
        Some("m5") => return Ok(Some(M5.get_or_init(m5_knowledge_catalog))),
        Some("b21-b22") => (
            include_str!("../../contracts/requirements/knowledge-docs-schema-catalog.b21-b22.json"),
            &STANDARD,
        ),
        Some("b13-b21-b22") => (
            include_str!(
                "../../contracts/requirements/knowledge-docs-schema-catalog.b13-b21-b22.json"
            ),
            &MEDIA,
        ),
        _ => return Err(SessionStoreError),
    };
    Ok(Some(cache.get_or_init(|| {
        serde_json::from_str(bytes).expect("pinned B2.3 catalog")
    })))
}

pub(crate) fn check_knowledge_docs(connection: &oracle::Connection) -> Result<(), DbError> {
    let spec = selected()
        .map_err(|_| DbError::SchemaNotReady)?
        .ok_or(DbError::SchemaNotReady)?;
    super::readiness::check_b22_catalog(connection, spec)
}

#[test]
fn m5_requires_all_knowledge_objects_in_the_unified_ledger() {
    let spec = m5_knowledge_catalog();
    let checksums = spec["migrationChecksums"].as_object().unwrap();
    let steps = spec["feature"]["steps"].as_array().unwrap();
    assert_eq!(checksums.len(), 127);
    assert_eq!(steps.len(), 3);
    for step in steps {
        assert_eq!(step["requiresRecorded"], true);
        assert!(checksums.contains_key(step["id"].as_str().unwrap()));
    }
}
