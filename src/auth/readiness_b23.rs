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

fn selected() -> Result<Option<&'static Value>, SessionStoreError> {
    static STANDARD: OnceLock<Value> = OnceLock::new();
    static MEDIA: OnceLock<Value> = OnceLock::new();

    let Some(scope) = std::env::var_os("NEKOTRIBE_B23_LEDGER_SCOPE") else {
        return Ok(None);
    };
    let (bytes, cache) = match scope.to_str() {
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
