//! SELECT-only Nuxt-compatible metadata checks for native 2FA entry points.
//! All dictionary reads for one check use a single Oracle connection.
use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Map, Value};

use crate::{
    auth::sessions::SessionStoreError,
    db::{
        oracle::{self, BindMap, DbError},
        row::oracle_row_to_db_row,
        value::DbValue,
    },
};

pub type SchemaSnapshot = Value;

const GLOBAL_MIGRATIONS: usize = 127;
const M5_PIN: &str = "347f4de4e14981d2da43d6fd76526c7f7ef5d28a6b95429dd205f020afda833a";
const B31_RELATED: [(&str, usize); 2] = [("knowledge-index-outbox", 3), ("push-delivery", 7)];

fn catalog(feature: &str) -> Result<Value, SessionStoreError> {
    let primary = if B31_RELATED.iter().any(|(id, _)| *id == feature) {
        "b31-persistence"
    } else {
        feature
    };
    let supplied;
    let (content, expected_id, count) = match primary {
        "two-factor" => (
            include_str!("../../contracts/requirements/two-factor-schema-catalog.json"),
            "AUTH-2FA-SCHEMA-CATALOG",
            9,
        ),
        "media-multipart" => {
            use sha2::{Digest, Sha256};
            if let Some(path) = std::env::var_os("NEKOTRIBE_B13_SCHEMA_CATALOG") {
                supplied = std::fs::read_to_string(path)
                    .map_err(|_| SessionStoreError)?
                    .replace("\r\n", "\n");
                let digest = hex::encode(Sha256::digest(supplied.as_bytes()));
                if !matches!(
                    digest.as_str(),
                    "1b90dbb99f7e57b4a9c0baad20841750ad73927ea212ea2a1a54c8840868005a"
                        | "9fffb0e7430b1e16fb8d95eda47e314f0a0e81004dc97075f96f913c20821fa4"
                        | "f3032871ec14872e8aeead95c781abc582b66bf70d1d69f965852b610252feb6"
                        | "c66d824e1b8bc7ddd08e8d70a10eba5b6ef0ff33f0ee3b026b85a48275a0e581"
                        | "038f8277af06113a07f8fcdfa1b600c213313add755e339a42e01136fd853607"
                ) {
                    return Err(SessionStoreError);
                }
                (supplied.as_str(), "MEDIA-MULTIPART-SCHEMA-CATALOG", 6)
            } else {
                (
                    include_str!("../../contracts/requirements/media-multipart-schema-catalog.json"),
                    "MEDIA-MULTIPART-SCHEMA-CATALOG",
                    6,
                )
            }
        }
        "media" => (
            include_str!("../../contracts/requirements/media-schema-catalog.json"),
            "MEDIA-SCHEMA-CATALOG",
            1,
        ),
        "user-settings" => (
            include_str!("../../contracts/requirements/user-settings-schema-catalog.json"),
            "USER-SETTINGS-SCHEMA-CATALOG",
            5,
        ),
        "ai-conversations" => (
            include_str!("../../contracts/requirements/ai-conversation-schema-catalog.json"),
            "AI-CONVERSATION-SCHEMA-CATALOG",
            6,
        ),
        "ai-skills" => (
            include_str!("../../contracts/requirements/ai-skill-schema-catalog.json"),
            "AI-SKILL-SCHEMA-CATALOG",
            1,
        ),
        "ai-user-provider" => (
            include_str!("../../contracts/requirements/ai-user-provider-schema-catalog.json"),
            "AI-USER-PROVIDER-SCHEMA-CATALOG",
            1,
        ),
        "direct-message-extras" => (
            include_str!("../../contracts/requirements/direct-message-extras-schema-catalog.json"),
            "DIRECT-MESSAGE-EXTRAS-SCHEMA-CATALOG",
            3,
        ),
        "post-polls" => (
            include_str!("../../contracts/requirements/post-polls-schema-catalog.json"),
            "POST-POLLS-SCHEMA-CATALOG",
            5,
        ),
        "post-drafts" => (
            include_str!("../../contracts/requirements/post-drafts-schema-catalog.json"),
            "POST-DRAFTS-SCHEMA-CATALOG",
            4,
        ),
        "profile-pinned-post" => (
            include_str!("../../contracts/requirements/profile-pinned-post-schema-catalog.json"),
            "PROFILE-PINNED-POST-SCHEMA-CATALOG",
            1,
        ),
        "post-markdown" => (
            include_str!("../../contracts/requirements/post-markdown-schema-catalog.json"),
            "POST-MARKDOWN-SCHEMA-CATALOG",
            1,
        ),
        "passkey-auth" => (
            include_str!("../../contracts/requirements/passkey-auth-schema-catalog.json"),
            "PASSKEY-AUTH-SCHEMA-CATALOG",
            4,
        ),
        "github-oauth" => (
            include_str!("../../contracts/requirements/github-oauth-schema-catalog.json"),
            "GITHUB-OAUTH-SCHEMA-CATALOG",
            3,
        ),
        "bookmark-collections" => {
            use sha2::{Digest, Sha256};
            if let Some(path) = std::env::var_os("NEKOTRIBE_B21_SCHEMA_CATALOG") {
                supplied = std::fs::read_to_string(path)
                    .map_err(|_| SessionStoreError)?
                    .replace("\r\n", "\n");
                let digest = hex::encode(Sha256::digest(supplied.as_bytes()));
                if !matches!(
                    digest.as_str(),
                    "eb37893546e3764d20a1ccc29c653ced45e8670e8a1ee5bdc545b900c241c9cc"
                        | "0b10df70aff9054a179a32d675776377d4a5570ab10c4df07cbf144a582be525"
                        | "9e70aa25e12f513e1bcd4151dcf40eb16c7f15918ff6c3c28d425e78b69083c1"
                        | "2f198404e21dfc7dce0927a2941fbd5ef6218224d9c88bc5a46e8d6fb0f0a00d"
                        | "eb83d447cbf2eee11bd2b2f7605835909576623ad75ba7a3a7047b891236bd6c"
                        | "be56b0b18c3e2eee588a31ab9ab9486d21a04689907a0362d0999d4ee195b84f"
                ) {
                    return Err(SessionStoreError);
                }
                (supplied.as_str(), "BOOKMARK-COLLECTIONS-SCHEMA-CATALOG", 5)
            } else {
                (
                    include_str!(
                        "../../contracts/requirements/bookmark-collections-schema-catalog.json"
                    ),
                    "BOOKMARK-COLLECTIONS-SCHEMA-CATALOG",
                    5,
                )
            }
        }
        "post-revisions" => {
            use sha2::{Digest, Sha256};
            if let Some(path) = std::env::var_os("NEKOTRIBE_B21_REVISION_CATALOG") {
                supplied = std::fs::read_to_string(path)
                    .map_err(|_| SessionStoreError)?
                    .replace("\r\n", "\n");
                let digest = hex::encode(Sha256::digest(supplied.as_bytes()));
                if !matches!(
                    digest.as_str(),
                    "70c02725476b667e0e8232cbf5966fc40c4657442ddde5486ddef2e433f3e3ad"
                        | "8ac0b2c6b1b004f6028369a37b4b8a3c55660d24bc9a8717d610e7e8dec161f0"
                        | "9cb32e66486b2022a1faff6ae1bb91928a6ec7544c62ce1d367b28e03708f1ea"
                        | "ce003ff01888f1f1a87f058d5200a501e038fe79c6af28faf5ade49539ef5d07"
                        | "e3ade0577f78b3fa6fcc5c6d034e0ea51209852d56fd1c2ea586f673df33cc98"
                ) {
                    return Err(SessionStoreError);
                }
                (supplied.as_str(), "POST-REVISIONS-SCHEMA-CATALOG", 3)
            } else {
                (
                    include_str!("../../contracts/requirements/post-revisions-schema-catalog.json"),
                    "POST-REVISIONS-SCHEMA-CATALOG",
                    3,
                )
            }
        }
        "ui-preferences" => (
            include_str!("../../contracts/requirements/ui-preferences-schema-catalog.json"),
            "UI-PREFERENCES-SCHEMA-CATALOG",
            1,
        ),
        "group-post-bookmarks" => (
            include_str!("../../contracts/requirements/group-post-bookmarks-schema-catalog.json"),
            "GROUP-POST-BOOKMARKS-SCHEMA-CATALOG",
            3,
        ),
        "user-feedback" => (
            include_str!("../../contracts/requirements/user-feedback-schema-catalog.json"),
            "USER-FEEDBACK-SCHEMA-CATALOG",
            3,
        ),
        "b31-persistence" => (
            include_str!("../../contracts/requirements/b31-persistence-schema-catalog.json"),
            "B31-PERSISTENCE-SCHEMA-CATALOG",
            18,
        ),
        _ => return Err(SessionStoreError),
    };
    let mut value: Value = serde_json::from_str(content).map_err(|_| SessionStoreError)?;
    let revision = match primary {
        "ai-conversations" => 4,
        "b31-persistence" => 4,
        "media-multipart" => 2,
        _ => 1,
    };
    if value["id"] != expected_id
        || value["revision"] != revision
        || value["feature"]["id"] != primary
        || value["feature"]["steps"].as_array().map(Vec::len) != Some(count)
        || value["migrationChecksums"]
            .as_object()
            .is_none_or(|v| v.is_empty())
    {
        return Err(SessionStoreError);
    }
    if primary == "b31-persistence" {
        prepare_b31(&mut value, feature)?;
    }
    if uses_inline_directions(feature) {
        for step in value["feature"]["steps"].as_array_mut().ok_or(SessionStoreError)? {
            if step["kind"] == "index" {
                normalize_inline_index(step)?;
            }
        }
    }
    super::readiness_b23::compose(&mut value)?;
    Ok(value)
}

// Related migrations share the ledger, but only their own endpoints should
// depend on their physical objects. Keep the D1 replacement scoped to step 117.
fn prepare_b31(value: &mut Value, requested: &str) -> Result<(), SessionStoreError> {
    let checksums = value["migrationChecksums"]
        .as_object()
        .ok_or(SessionStoreError)?;
    let related = array(value, "relatedFeatures").ok_or(SessionStoreError)?;
    if checksums.len() != GLOBAL_MIGRATIONS || related.len() != B31_RELATED.len() {
        return Err(SessionStoreError);
    }
    let mut seen = BTreeSet::new();
    let mut selected = None;
    for (id, count) in std::iter::once(("b31-persistence", 18)).chain(B31_RELATED) {
        let section = if id == "b31-persistence" {
            &value["feature"]
        } else {
            related
                .iter()
                .find(|item| item["id"] == id)
                .ok_or(SessionStoreError)?
        };
        let steps = array(section, "steps").ok_or(SessionStoreError)?;
        if steps.len() != count {
            return Err(SessionStoreError);
        }
        for step in steps {
            let key = text(step, "id").ok_or(SessionStoreError)?;
            if !checksums.contains_key(key) || !seen.insert(key) {
                return Err(SessionStoreError);
            }
        }
        if requested == id {
            selected = Some(section.clone());
        }
    }
    value["feature"] = selected.ok_or(SessionStoreError)?;
    if requested == "b31-persistence" {
        let steps = value["feature"]["steps"]
            .as_array_mut()
            .ok_or(SessionStoreError)?;
        apply_export_status_replacement(steps)?;
    }
    Ok(())
}

// The original CREATE TABLE checksum stays unchanged. Only the later named
// replacement describes the live status check, as in Nuxt currentConstraints.
fn apply_export_status_replacement(steps: &mut [Value]) -> Result<(), SessionStoreError> {
    let (replacement, earlier) = steps.split_last_mut().ok_or(SessionStoreError)?;
    let [check] = array(replacement, "constraints").ok_or(SessionStoreError)?.as_slice() else {
        return Err(SessionStoreError);
    };
    if replacement["kind"] != "constraint"
        || replacement["id"] != "p4-d1-export-status-failed-v1"
        || replacement["table"] != "N_ACCOUNT_EXPORT_JOBS"
        || replacement["name"] != "CK_EXPORT_JOBS_STATUS"
        || check["name"] != replacement["name"]
        || check["type"] != "C"
        || check["legacyExpression"] != replacement["previousExpression"]
    {
        return Err(SessionStoreError);
    }
    let table = earlier.iter_mut()
        .find(|step| step["kind"] == "table" && step["table"] == replacement["table"])
        .ok_or(SessionStoreError)?;
    let checks = table["constraints"].as_array_mut().ok_or(SessionStoreError)?;
    let old = checks.iter().position(|c| {
        c["type"] == "C"
            && c["name"] == replacement["name"]
            && c["expression"] == replacement["previousExpression"]
    }).ok_or(SessionStoreError)?;
    checks.remove(old);
    Ok(())
}

fn uses_inline_directions(feature: &str) -> bool {
    matches!(
        feature,
        "b31-persistence"
            | "knowledge-index-outbox"
            | "push-delivery"
            | "group-post-bookmarks"
            | "user-feedback"
    )
}

// Wave 4 catalogs embed ASC/DESC in each key. Adapt them to
// the existing ordered index checks without modifying the migration ledger.
fn normalize_inline_index(step: &mut Value) -> Result<(), SessionStoreError> {
    let keys = step["columns"].as_array().ok_or(SessionStoreError)?;
    if keys.is_empty() || step.get("directions").is_some() {
        return Err(SessionStoreError);
    }
    let mut columns = Vec::new();
    let mut directions = Vec::new();
    for key in keys {
        let mut parts = key.as_str().ok_or(SessionStoreError)?.split_whitespace();
        let column = parts.next().ok_or(SessionStoreError)?;
        let direction = parts.next().ok_or(SessionStoreError)?;
        if !matches!(direction, "ASC" | "DESC") || parts.next().is_some() {
            return Err(SessionStoreError);
        }
        columns.push(Value::String(column.to_owned()));
        directions.push(Value::String(direction.to_owned()));
    }
    if let Some(column) = push_unique_column(text(step, "name").ok_or(SessionStoreError)?) {
        if step["table"] != "N_PUSH_SUBSCRIPTIONS"
            || columns != [json!(column)]
            || directions != [json!("ASC")]
        {
            return Err(SessionStoreError);
        }
    }
    step["columns"] = Value::Array(columns);
    step["directions"] = Value::Array(directions);
    Ok(())
}

fn push_unique_column(index: &str) -> Option<&'static str> {
    match index {
        "UQ_PUSH_ENDPOINT" => Some("ENDPOINT"),
        "UQ_PUSH_DEVICE_TOKEN" => Some("DEVICE_TOKEN"),
        _ => None,
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}
fn number(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        let parsed = if let Some(text) = value.as_str() {
            text.trim().parse::<f64>().ok()?
        } else {
            value.as_f64()?
        };
        if parsed.is_finite() && parsed.fract() == 0.0 && parsed.abs() <= 9_007_199_254_740_991.0 {
            Some(parsed as i64)
        } else {
            None
        }
    })
}
fn array<'a>(value: &'a Value, key: &str) -> Option<&'a Vec<Value>> {
    value.get(key)?.as_array()
}

// Matches Nuxt's normalization of SQL syntax while preserving quoted literals.
fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn normalized(value: Option<&str>) -> String {
    let mut result = String::new();
    let mut chars = value.unwrap_or("").chars().peekable();
    let mut quoted = false;
    while let Some(c) = chars.next() {
        if c == '\'' {
            result.push(c);
            if quoted && chars.peek() == Some(&'\'') {
                result.push(chars.next().unwrap());
            } else {
                quoted = !quoted;
            }
        } else if quoted {
            result.push(c);
        } else if !js_whitespace(c) && c != '"' {
            result.extend(c.to_uppercase());
        }
    }
    loop {
        if !result.starts_with('(') || !result.ends_with(')') {
            break;
        }
        let mut depth = 0i32;
        let mut quoted = false;
        let chars: Vec<char> = result.chars().collect();
        let mut early = false;
        let mut i = 0;
        while i + 1 < chars.len() {
            if chars[i] == '\'' {
                if quoted && i + 1 < chars.len() && chars[i + 1] == '\'' {
                    i += 2;
                    continue;
                }
                quoted = !quoted;
            } else if !quoted {
                if chars[i] == '(' {
                    depth += 1;
                }
                if chars[i] == ')' {
                    depth -= 1;
                    if depth == 0 {
                        early = true;
                        break;
                    }
                }
            }
            i += 1;
        }
        if early {
            break;
        }
        result = chars[1..chars.len() - 1].iter().collect();
    }
    // The catalog uses only literal IN sets; normalize order and duplicates.
    if let Some((head, tail)) = result.split_once("IN(") {
        if !head.is_empty()
            && head
                .chars()
                .enumerate()
                .all(|(i, c)| c.is_ascii_uppercase() || (i > 0 && (c.is_ascii_digit() || c == '_')))
            && tail.ends_with(')')
        {
            let members: Vec<_> = tail[..tail.len() - 1].split(',').collect();
            let literal =
                regex::Regex::new(r"^(?:'(?:[^']|'')*'|-?\d+(?:\.\d+)?)$").expect("static regex");
            if members.iter().all(|s| literal.is_match(s)) {
                let sorted: BTreeSet<_> = members.into_iter().collect();
                return format!(
                    "{head}IN({})",
                    sorted.into_iter().collect::<Vec<_>>().join(",")
                );
            }
        }
    }
    result
}

fn normalized_json(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => Some(normalized(None)),
        Some(Value::String(value)) => Some(normalized(Some(value))),
        Some(Value::Number(value)) => Some(normalized(Some(&value.to_string()))),
        Some(Value::Bool(value)) => Some(normalized(Some(if *value { "true" } else { "false" }))),
        _ => None,
    }
}

fn matches_column(expected: &Value, actual: &Value) -> bool {
    let Some(kind) = text(expected, "type") else {
        return false;
    };
    let Some(nullable) = expected.get("nullable").and_then(Value::as_bool) else {
        return false;
    };
    let Some(actual_default) = normalized_json(actual.get("DATA_DEFAULT")) else {
        return false;
    };
    let Some(expected_default) = normalized_json(expected.get("default")) else {
        return false;
    };
    if text(actual, "NULLABLE") != Some(if nullable { "Y" } else { "N" })
        || actual_default != expected_default
    {
        return false;
    }
    if kind == "NUMBER" {
        return text(actual, "DATA_TYPE") == Some("NUMBER")
            && actual.get("DATA_PRECISION").is_none_or(Value::is_null)
            && actual.get("DATA_SCALE").is_none_or(Value::is_null);
    }
    if let Some(inner) = kind
        .strip_prefix("NUMBER(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let mut parts = inner.split(',');
        let precision = parts.next().and_then(|s| s.parse::<i64>().ok());
        let scale = parts
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let actual_scale = match actual.get("DATA_SCALE") {
            Some(Value::Null) => Some(0),
            Some(value) => number(value),
            None => None,
        };
        return text(actual, "DATA_TYPE") == Some("NUMBER")
            && precision == actual.get("DATA_PRECISION").and_then(number)
            && actual_scale == Some(scale);
    }
    if let Some(inner) = kind
        .strip_prefix("VARCHAR2(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let mut unit = text(expected, "charUsed");
        let length = if let Some(bytes) = inner.strip_suffix(" BYTE") {
            if unit.is_some_and(|u| u != "B") {
                return false;
            }
            unit = Some("B");
            bytes
        } else {
            inner
        };
        let Ok(length) = length.parse::<i64>() else {
            return false;
        };
        let length_key = if unit == Some("B") { "DATA_LENGTH" } else { "CHAR_LENGTH" };
        return text(actual, "DATA_TYPE") == Some("VARCHAR2")
            && Some(length) == actual.get(length_key).and_then(number)
            && unit.is_none_or(|unit| text(actual, "CHAR_USED") == Some(unit));
    }
    text(actual, "DATA_TYPE")
        == Some(if kind == "TIMESTAMP" {
            "TIMESTAMP(6)"
        } else {
            kind
        })
}

fn matches_constraint(expected: &Value, actual: &Value) -> bool {
    let Some(kind) = text(expected, "type") else {
        return false;
    };
    if text(actual, "CONSTRAINT_TYPE") != Some(kind)
        || text(actual, "STATUS") != Some("ENABLED")
        || text(actual, "VALIDATED") != Some("VALIDATED")
    {
        return false;
    }
    if kind == "C" {
        // Inline CHECK names can be generated by Oracle. Compare their predicates.
        let expression = normalized(text(expected, "expression"));
        return !expression.is_empty()
            && normalized(text(actual, "SEARCH_CONDITION_VC")) == expression;
    }
    if expected.get("columns") != actual.get("columns") {
        return false;
    }
    kind != "R"
        || (expected.get("referencedTable") == actual.get("REFERENCED_TABLE")
            && expected.get("deleteRule") == actual.get("DELETE_RULE")
            && expected.get("referencedColumns") == actual.get("referencedColumns"))
}

fn matches_table(expected: &Value, actual: &Value) -> bool {
    let Some(columns) = array(expected, "columns") else {
        return false;
    };
    let Some(actual_columns) = array(actual, "columns") else {
        return false;
    };
    let Some(constraints) = array(expected, "constraints") else {
        return false;
    };
    let Some(actual_constraints) = array(actual, "constraints") else {
        return false;
    };
    columns.iter().all(|c| {
        actual_columns
            .iter()
            .find(|a| text(a, "COLUMN_NAME") == text(c, "name"))
            .is_some_and(|a| matches_column(c, a))
    }) && constraints
        .iter()
        .all(|c| actual_constraints.iter().any(|a| matches_constraint(c, a)))
}

fn matches_export_status(step: &Value, table: &Value) -> bool {
    let Some(checks) = array(table, "constraints") else {
        return false;
    };
    let mut found = false;
    for check in checks {
        if check["CONSTRAINT_NAME"] == step["name"] {
            if found || !matches_constraint(&step["constraints"][0], check) {
                return false;
            }
            found = true;
        } else if check["CONSTRAINT_TYPE"] == "C" {
            // Another STATUS restriction can still prevent writing failed jobs.
            let expression = normalized(text(check, "SEARCH_CONDITION_VC"));
            let uses_status = array(check, "columns")
                .is_some_and(|cols| cols.iter().any(|col| col == "STATUS"));
            if (uses_status || expression.starts_with("STATUSIN(")) && expression != "STATUSISNOTNULL" {
                return false;
            }
        }
    }
    found
}

fn matches_recorded_table(expected: &Value, actual: &Value, ledger: bool) -> bool {
    let (Some(columns), Some(actual_columns), Some(expected_keys), Some(keys)) = (
        array(expected, "columns"), array(actual, "columns"),
        array(expected, "constraints"), array(actual, "constraints"),
    ) else {
        return false;
    };
    if columns.len() != actual_columns.len() || !matches_table(expected, actual) {
        return false;
    }
    let mut seen = BTreeSet::new();
    for key in keys {
        if text(key, "CONSTRAINT_TYPE") == Some("C") {
            let condition = normalized(text(key, "SEARCH_CONDITION_VC"));
            if columns.iter().any(|column| {
                column["nullable"] == false && text(column, "name")
                    .is_some_and(|name| condition == format!("{name}ISNOTNULL"))
            }) {
                continue;
            }
        }
        let Some((i, _)) = expected_keys.iter().enumerate().find(|(_, wanted)| {
            (ledger || text(wanted, "name") == text(key, "CONSTRAINT_NAME"))
                && matches_constraint(wanted, key)
        }) else {
            return false;
        };
        if text(key, "DEFERRABLE") != Some("NOT DEFERRABLE") || !seen.insert(i) {
            return false;
        }
    }
    seen.len() == expected_keys.len()
}

pub fn validate_snapshot(snapshot: &SchemaSnapshot) -> Result<(), SessionStoreError> {
    validate_feature_snapshot(snapshot, "two-factor")
}
pub fn validate_feature_snapshot(
    snapshot: &SchemaSnapshot,
    feature_name: &str,
) -> Result<(), SessionStoreError> {
    validate_catalog_snapshot(snapshot, &catalog(feature_name)?)
}

fn validate_catalog_snapshot(
    snapshot: &SchemaSnapshot,
    spec: &Value,
) -> Result<(), SessionStoreError> {
    let owner = snapshot.get("owner").ok_or(SessionStoreError)?;
    let user = text(owner, "user")
        .filter(|s| !s.is_empty())
        .ok_or(SessionStoreError)?;
    if text(owner, "schema") != Some(user) {
        return Err(SessionStoreError);
    }
    let tables = snapshot
        .get("tables")
        .and_then(Value::as_object)
        .ok_or(SessionStoreError)?;
    let ledger = snapshot
        .get("ledgerPresent")
        .and_then(Value::as_bool)
        .ok_or(SessionStoreError)?;
    if ledger {
        let expected = spec.get("ledger").ok_or(SessionStoreError)?;
        let actual = tables.get("N_SCHEMA_MIGRATIONS").ok_or(SessionStoreError)?;
        let has_recorded_objects = array(&spec["feature"], "steps")
            .is_some_and(|steps| steps.iter().any(|step| step["requiresRecorded"] == true));
        let matches_ledger = if has_recorded_objects {
            matches_recorded_table(expected, actual, true)
        } else {
            matches_table(expected, actual)
        };
        if !matches_ledger {
            return Err(SessionStoreError);
        }
        let checksums = spec
            .get("migrationChecksums")
            .and_then(Value::as_object)
            .ok_or(SessionStoreError)?;
        let records = array(snapshot, "records").ok_or(SessionStoreError)?;
        for record in records {
            let id = text(record, "STEP_ID").ok_or(SessionStoreError)?;
            let expected = checksums
                .get(id)
                .and_then(Value::as_str)
                .ok_or(SessionStoreError)?;
            let actual = text(record, "CHECKSUM").ok_or(SessionStoreError)?;
            if expected != actual {
                return Err(SessionStoreError);
            }
        }
    }
    let feature = spec.get("feature").ok_or(SessionStoreError)?;
    for step in array(feature, "steps").ok_or(SessionStoreError)? {
        let name = text(step, "name").ok_or(SessionStoreError)?;
        let recorded = step["requiresRecorded"] == true;
        if recorded
            && (!ledger || !array(snapshot, "records").is_some_and(|rows| {
                rows.iter().any(|row| row["STEP_ID"] == step["id"])
            }))
        {
            return Err(SessionStoreError);
        }
        match text(step, "kind") {
            Some("constraint") if step["id"] == "p4-d1-export-status-failed-v1" => {
                let table = text(step, "table").ok_or(SessionStoreError)?;
                if !tables.get(table).is_some_and(|actual| matches_export_status(step, actual)) {
                    return Err(SessionStoreError);
                }
            }
            Some("table" | "column") => {
                let table = text(step, "table").ok_or(SessionStoreError)?;
                if !tables.get(table).is_some_and(|actual| {
                    if recorded {
                        matches_recorded_table(step, actual, false)
                    } else {
                        matches_table(step, actual)
                    }
                }) {
                    return Err(SessionStoreError);
                }
            }
            Some("sequence") => {
                let actual = snapshot
                    .get("sequences")
                    .and_then(|v| v.get(name))
                    .ok_or(SessionStoreError)?;
                if actual.get("INCREMENT_BY").and_then(number) != Some(1)
                    || text(actual, "CYCLE_FLAG") != Some("N")
                    || step.get("maxValue").is_some_and(|max| {
                        number(max) != actual.get("MAX_VALUE").and_then(number)
                    })
                {
                    return Err(SessionStoreError);
                }
            }
            Some("index") => {
                let actual = snapshot
                    .get("indexes")
                    .and_then(|v| v.get(name))
                    .ok_or(SessionStoreError)?;
                let wanted = array(step, "columns").ok_or(SessionStoreError)?;
                let cols = array(actual, "columns").ok_or(SessionStoreError)?;
                let directions = array(step, "directions");
                let uniqueness = if push_unique_column(name).is_some() {
                    "UNIQUE"
                } else {
                    "NONUNIQUE"
                };
                if (recorded
                    && (text(actual, "TABLE_OWNER") != Some(user)
                        || text(actual, "VISIBILITY") != Some("VISIBLE")
                        || !matches!(
                            text(actual, "INDEX_TYPE"),
                            Some("NORMAL" | "FUNCTION-BASED NORMAL")
                        )
                        || text(actual, "FUNCIDX_STATUS") == Some("DISABLED")))
                    || text(actual, "TABLE_NAME") != text(step, "table")
                    || text(actual, "UNIQUENESS") != Some(uniqueness)
                    || text(actual, "STATUS") != Some("VALID")
                    || cols.len() != wanted.len()
                    || directions.is_some_and(|items| items.len() != wanted.len())
                    || !cols.iter().zip(wanted).enumerate().all(|(i, (a, e))| {
                        let direction = directions.map_or(Some("ASC"), |items| items[i].as_str());
                        if text(a, "DESCEND") != direction
                            || (recorded && a.get("COLUMN_POSITION").and_then(number) != Some(i as i64 + 1))
                        {
                            return false;
                        }
                        let (Some(column), Some(name)) = (text(a, "COLUMN_NAME"), e.as_str()) else {
                            return false;
                        };
                        match direction {
                            Some("ASC") => column == name,
                            Some("DESC") => {
                                let expression = normalized(text(a, "COLUMN_EXPRESSION"));
                                let generated = column.strip_prefix("SYS_NC")
                                    .and_then(|value| value.strip_suffix('$'))
                                    .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()));
                                if generated {
                                    expression == name || expression == format!("SYS_OP_DESCEND({name})")
                                } else {
                                    column == name && (expression.is_empty() || expression == name
                                        || expression == format!("SYS_OP_DESCEND({name})"))
                                }
                            }
                            _ => false,
                        }
                    })
                {
                    return Err(SessionStoreError);
                }
            }
            _ => return Err(SessionStoreError),
        }
    }
    Ok(())
}

fn query(
    connection: &::oracle::Connection,
    sql: &'static str,
    binds: BindMap,
) -> Result<Vec<Value>, DbError> {
    debug_assert!(sql.starts_with("SELECT "));
    let values = oracle::bind_values(binds);
    let refs = oracle::bind_refs(&values);
    connection
        .query_named(sql, &refs)?
        .map(|row| {
            let row = oracle_row_to_db_row(&row?)?;
            Ok(serde_json::to_value(row).expect("serializable database row"))
        })
        .collect()
}
fn bind(key: &str, value: &str) -> BindMap {
    BTreeMap::from([(key.to_owned(), DbValue::String(value.to_owned()))])
}

/// Collects only public Oracle dictionary metadata and ledger checksums; no DDL.
pub(crate) fn collect_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("two-factor", |sql, binds| query(connection, sql, binds))
}
pub(crate) fn check_preview_columns(conn: &::oracle::Connection) -> Result<(), DbError> {
    let rows = query(conn, "SELECT column_name, data_type, char_length, nullable, data_default, char_used FROM user_tab_columns WHERE USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND table_name='N_MEDIA_ASSETS' AND column_name IN ('BLURHASH','MEDIUM_STORAGE_KEY')", BindMap::new())?;
    let spec = catalog("media-multipart").map_err(|_| DbError::SchemaNotReady)?;
    for step in array(&spec["feature"], "steps").ok_or(DbError::SchemaNotReady)? {
        if text(step, "kind") == Some("column") && !matches_table(step, &json!({"columns":rows,"constraints":[]})) {
            return Err(DbError::SchemaNotReady);
        }
    }
    Ok(())
}

pub(crate) fn check_private_scope(conn: &::oracle::Connection) -> Result<(), DbError> {
    let columns = query(conn, "SELECT column_name, data_type, char_length, nullable, data_default, char_used FROM user_tab_columns WHERE USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND table_name='N_MEDIA_ASSETS' AND column_name='ACCESS_SCOPE'", BindMap::new())?;
    let constraints = query(conn, "SELECT constraint_type, search_condition_vc, status, validated FROM user_constraints WHERE table_name='N_MEDIA_ASSETS' AND constraint_type='C'", BindMap::new())?;
    let expected = json!({
        "columns":[{"name":"ACCESS_SCOPE","type":"VARCHAR2(16)","nullable":false,"default":"'public'"}],
        "constraints":[{"type":"C","expression":"access_scope IN ('public','chat','post')"}]
    });
    matches_table(&expected, &json!({"columns":columns,"constraints":constraints}))
        .then_some(()).ok_or(DbError::SchemaNotReady)
}

pub(crate) fn check_multipart(conn: &::oracle::Connection) -> Result<(), DbError> {
    let snapshot=collect_feature_with("media-multipart", |sql, binds| query(conn,sql,binds))?;
    validate_feature_snapshot(&snapshot,"media-multipart").map_err(|_|DbError::SchemaNotReady)
}
pub(crate) fn collect_media_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("media", |sql, binds| query(connection, sql, binds))
}
pub(crate) fn collect_user_settings_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("user-settings", |sql, binds| query(connection, sql, binds))
}
pub(crate) fn collect_ui_preferences_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("ui-preferences", |sql, binds| query(connection, sql, binds))
}
pub(crate) fn collect_group_post_bookmarks_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("group-post-bookmarks", |sql, binds| {
        query(connection, sql, binds)
    })
}
pub(crate) fn collect_user_feedback_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("user-feedback", |sql, binds| query(connection, sql, binds))
}
pub(crate) fn collect_b31_persistence_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("b31-persistence", |sql, binds| {
        query(connection, sql, binds)
    })
}
pub(crate) fn collect_ai_conversation_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("ai-conversations", |sql, binds| {
        query(connection, sql, binds)
    })
}

pub(crate) fn collect_ai_skill_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("ai-skills", |sql, binds| query(connection, sql, binds))
}

pub(crate) fn collect_ai_user_provider_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("ai-user-provider", |sql, binds| query(connection, sql, binds))
}

pub(crate) fn collect_direct_extras_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("direct-message-extras", |sql, binds| query(connection, sql, binds))
}

pub(crate) fn collect_profile_pin_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("profile-pinned-post", |sql, binds| query(connection, sql, binds))
}

pub(crate) fn passkey_ready(connection: &::oracle::Connection) -> bool {
    collect_feature_with("passkey-auth", |sql, binds| query(connection, sql, binds))
        .is_ok_and(|snapshot| validate_feature_snapshot(&snapshot, "passkey-auth").is_ok())
}

pub(crate) fn github_oauth_ready(connection: &::oracle::Connection) -> bool {
    collect_feature_with("github-oauth", |sql, binds| query(connection, sql, binds))
        .is_ok_and(|snapshot| validate_feature_snapshot(&snapshot, "github-oauth").is_ok())
}

pub(crate) fn check_bookmark_collections(connection: &::oracle::Connection) -> Result<(), DbError> {
    let snapshot = collect_feature_with("bookmark-collections", |sql, binds| query(connection, sql, binds))
        .map_err(|_| DbError::SchemaNotReady)?;
    validate_feature_snapshot(&snapshot, "bookmark-collections").map_err(|_| DbError::SchemaNotReady)
}

pub(crate) fn check_post_revisions(connection: &::oracle::Connection) -> Result<(), DbError> {
    let snapshot = collect_feature_with("post-revisions", |sql, binds| query(connection, sql, binds))
        .map_err(|_| DbError::SchemaNotReady)?;
    validate_feature_snapshot(&snapshot, "post-revisions").map_err(|_| DbError::SchemaNotReady)
}

/// Collects an Oracle dictionary snapshot through an injected SELECT executor.
pub fn collect_with<F>(read: F) -> Result<Value, DbError>
where
    F: FnMut(&'static str, BindMap) -> Result<Vec<Value>, DbError>,
{
    collect_feature_with("two-factor", read)
}
pub fn collect_feature_with<F>(feature: &str, read: F) -> Result<Value, DbError>
where
    F: FnMut(&'static str, BindMap) -> Result<Vec<Value>, DbError>,
{
    let spec = catalog(feature).map_err(|_| DbError::SchemaNotReady)?;
    collect_catalog_with(&spec, read)
}

pub(crate) fn load_b22_catalog(env: &str, digests: &[&str], embedded: &str) -> Option<Value> {
    use sha2::{Digest, Sha256};
    use std::{fs::File, io::Read, path::PathBuf};

    fn load(path: PathBuf) -> Option<Vec<u8>> {
        const LIMIT: usize = 512 * 1024;
        if !path.is_absolute() {
            return None;
        }
        let mut bytes = Vec::new();
        File::open(path)
            .ok()?
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut bytes)
            .ok()?;
        (bytes.len() <= LIMIT).then_some(bytes)
    }

    let normalized = match std::env::var_os(env) {
        Some(path) => {
            let bytes = load(PathBuf::from(path))?;
            std::str::from_utf8(&bytes).ok()?.replace("\r\n", "\n")
        }
        None => embedded.replace("\r\n", "\n"),
    };
    let digest = format!("{:x}", Sha256::digest(normalized.as_bytes()));
    if !digests.contains(&digest.as_str()) {
        return None;
    }
    let mut spec: Value = serde_json::from_str(&normalized).ok()?;
    if let Some(path) = std::env::var_os("NEKOTRIBE_B22_COMBINED_LEDGER") {
        const PIN: &str = "a42ea01611d3ff00c3bc666242b2785999c1b273ff574a4211d5d5541c6705d3";
        let combined: Value = serde_json::from_slice(&load(PathBuf::from(path))?).ok()?;
        let checksums: BTreeMap<String, String> =
            serde_json::from_value(combined.get("migrationChecksums")?.clone()).ok()?;
        let mut hash = Sha256::new();
        for (id, checksum) in &checksums {
            hash.update(format!("{id}\t{checksum}\n"));
        }
        const D1_PIN: &str = "6d79201ff762d0e0cb2b83055cee7da7a1adbc1c214eaba4e3dbe7f90442360f";
        let digest = format!("{:x}", hash.finalize());
        if !matches!(
            (checksums.len(), digest.as_str()),
            (80, PIN) | (117, D1_PIN) | (GLOBAL_MIGRATIONS, M5_PIN)
        ) {
            return None;
        }
        if !spec.get("migrationChecksums")?.as_object()?.iter().all(|(id, checksum)| {
            checksums.get(id).is_some_and(|value| checksum.as_str() == Some(value.as_str()))
        }) {
            return None;
        }
        spec["migrationChecksums"] = serde_json::to_value(checksums).ok()?;
    }
    super::readiness_b23::compose(&mut spec).ok()?;
    Some(spec)
}

pub(crate) fn check_chat_threads(
    connection: &::oracle::Connection,
    spec: &Value,
) -> Result<(), DbError> {
    check_b22_catalog(connection, spec)
}

pub(crate) fn check_outbox(
    connection: &::oracle::Connection,
    feature: &str,
) -> Result<(), DbError> {
    let spec = catalog(feature).map_err(|_| DbError::SchemaNotReady)?;
    let snapshot = collect_catalog_with(&spec, |sql, binds| query(connection, sql, binds))?;
    validate_catalog_snapshot(&snapshot, &spec).map_err(|_| DbError::SchemaNotReady)
}

pub(crate) fn check_b22_catalog(
    connection: &::oracle::Connection,
    spec: &Value,
) -> Result<(), DbError> {
    let snapshot = collect_catalog_with(spec, |sql, binds| query(connection, sql, binds))?;
    let records = snapshot["records"]
        .as_array()
        .ok_or(DbError::SchemaNotReady)?;
    let steps = spec["feature"]["steps"]
        .as_array()
        .ok_or(DbError::SchemaNotReady)?;
    if snapshot["ledgerPresent"] != true
        || steps
            .iter()
            .any(|step| !records.iter().any(|record| record["STEP_ID"] == step["id"]))
    {
        return Err(DbError::SchemaNotReady);
    }
    validate_catalog_snapshot(&snapshot, spec).map_err(|_| DbError::SchemaNotReady)
}

fn collect_catalog_with<F>(spec: &Value, mut read: F) -> Result<Value, DbError>
where
    F: FnMut(&'static str, BindMap) -> Result<Vec<Value>, DbError>,
{
    let steps = spec["feature"]["steps"]
        .as_array()
        .ok_or(DbError::SchemaNotReady)?;
    let mut table_names = BTreeSet::from(["N_SCHEMA_MIGRATIONS".to_owned()]);
    let mut sequence_names = BTreeSet::new();
    let mut index_names = BTreeSet::new();
    for step in steps {
        let name = text(step, "name").ok_or(DbError::SchemaNotReady)?;
        match text(step, "kind") {
            Some("table" | "column" | "constraint") => {
                table_names.insert(
                    text(step, "table")
                        .ok_or(DbError::SchemaNotReady)?
                        .to_owned(),
                );
            }
            Some("sequence") => {
                sequence_names.insert(name.to_owned());
            }
            Some("index") => {
                index_names.insert(name.to_owned());
            }
            _ => return Err(DbError::SchemaNotReady),
        }
    }
    let identity = read("SELECT USER AS USER_NAME, SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS SCHEMA_NAME FROM dual", BindMap::new())?;
    let owner = identity.first().cloned().unwrap_or(Value::Null);
    let user = text(&owner, "USER_NAME")
        .filter(|v| !v.is_empty())
        .ok_or(DbError::SchemaNotReady)?;
    if text(&owner, "SCHEMA_NAME") != Some(user) {
        return Err(DbError::SchemaNotReady);
    }
    let strict = steps.iter().any(|step| step["requiresRecorded"] == true);
    if strict {
        prove_object(&mut read, "N_SCHEMA_MIGRATIONS", "TABLE")?;
        for step in steps.iter().filter(|step| step["requiresRecorded"] == true) {
            let name = text(step, "name").ok_or(DbError::SchemaNotReady)?;
            let kind = match text(step, "kind") {
                Some("table") => "TABLE",
                Some("sequence") => "SEQUENCE",
                Some("index") => "INDEX",
                _ => return Err(DbError::SchemaNotReady),
            };
            prove_object(&mut read, name, kind)?;
        }
    }
    let mut tables = Map::new();
    for table in table_names {
        let exists = read(
            if strict {
                "SELECT table_name AS NAME FROM user_tables WHERE table_name = :name AND temporary = 'N'"
            } else {
                "SELECT table_name AS NAME FROM user_tables WHERE table_name = :name"
            },
            bind("name", &table),
        )?;
        if exists.is_empty() {
            continue;
        }
        let cols = read("SELECT column_name, data_type, data_precision, data_scale, char_length, nullable, data_default, char_used, data_length FROM user_tab_columns WHERE table_name = :table_name", bind("table_name", &table))?;
        let constraints = read("SELECT c.constraint_name, c.constraint_type, c.search_condition_vc, c.delete_rule, c.status, c.validated, c.deferrable, r.table_name AS referenced_table, c.r_owner AS referenced_owner FROM user_constraints c LEFT JOIN user_constraints r ON r.constraint_name = c.r_constraint_name AND c.r_owner = USER WHERE c.table_name = :table_name", bind("table_name", &table))?;
        let constraint_cols = read("SELECT c.constraint_name, c.column_name, c.position, r.column_name AS referenced_column FROM user_cons_columns c LEFT JOIN user_constraints f ON f.constraint_name = c.constraint_name LEFT JOIN user_cons_columns r ON r.constraint_name = f.r_constraint_name AND r.position = c.position AND f.r_owner = USER WHERE c.table_name = :table_name ORDER BY c.constraint_name, c.position", bind("table_name", &table))?;
        let mut enriched = Vec::new();
        for mut item in constraints {
            let name = text(&item, "CONSTRAINT_NAME");
            let rows: Vec<_> = constraint_cols
                .iter()
                .filter(|c| text(c, "CONSTRAINT_NAME") == name)
                .collect();
            let columns: Vec<_> = rows
                .iter()
                .map(|r| r.get("COLUMN_NAME").cloned().unwrap_or(Value::Null))
                .collect();
            let refs: Vec<_> = rows
                .iter()
                .map(|r| r.get("REFERENCED_COLUMN").cloned().unwrap_or(Value::Null))
                .collect();
            if let Some(obj) = item.as_object_mut() {
                obj.insert("columns".into(), json!(columns));
                obj.insert("referencedColumns".into(), json!(refs));
            }
            enriched.push(item);
        }
        tables.insert(table, json!({"columns":cols,"constraints":enriched}));
    }
    let ledger_present = tables.contains_key("N_SCHEMA_MIGRATIONS");
    let records = if ledger_present {
        read(
            "SELECT step_id, checksum FROM n_schema_migrations",
            BindMap::new(),
        )?
    } else {
        Vec::new()
    };
    let mut sequences = Map::new();
    for name in sequence_names {
        if let Some(row) = read("SELECT sequence_name, increment_by, cycle_flag, max_value FROM user_sequences WHERE sequence_name = :name", bind("name", &name))?.into_iter().next() { sequences.insert(name, row); }
    }
    let mut indexes = Map::new();
    for name in index_names {
        if let Some(mut row) = read("SELECT index_name, table_name, uniqueness, status, table_owner, index_type, visibility, funcidx_status FROM user_indexes WHERE index_name = :name", bind("name", &name))?.into_iter().next() {
            let mut cols = read("SELECT column_name, descend, column_position FROM user_ind_columns WHERE index_name = :name ORDER BY column_position", bind("name", &name))?;
            if strict || text(&spec["feature"], "id").is_some_and(uses_inline_directions) {
                for (i, column) in cols.iter_mut().enumerate() {
                    if text(column, "DESCEND") != Some("DESC") {
                        continue;
                    }
                    let expression = read(
                        "SELECT column_expression FROM user_ind_expressions WHERE index_name = :name AND column_position = :position",
                        BTreeMap::from([
                            ("name".to_owned(), DbValue::String(name.clone())),
                            ("position".to_owned(), DbValue::I64(i as i64 + 1)),
                        ]),
                    )?;
                    if let [value] = expression.as_slice() {
                        column["COLUMN_EXPRESSION"] = value["COLUMN_EXPRESSION"].clone();
                    } else if !expression.is_empty() {
                        return Err(DbError::SchemaNotReady);
                    }
                }
            }
            if let Some(obj) = row.as_object_mut() { obj.insert("columns".into(), json!(cols)); }
            indexes.insert(name, row);
        }
    }
    Ok(
        json!({"owner":{"user":owner.get("USER_NAME"),"schema":owner.get("SCHEMA_NAME")}, "ledgerPresent":ledger_present, "tables":tables, "records":records, "sequences":sequences, "indexes":indexes}),
    )
}

fn prove_object<F>(read: &mut F, name: &str, kind: &str) -> Result<(), DbError>
where
    F: FnMut(&'static str, BindMap) -> Result<Vec<Value>, DbError>,
{
    let objects = read(
        "SELECT object_type FROM user_objects WHERE object_name = :name",
        bind("name", name),
    )?;
    let public = read(
        "SELECT synonym_name FROM all_synonyms WHERE owner = 'PUBLIC' AND synonym_name = :name",
        bind("name", name),
    )?;
    if let [object] = objects.as_slice() {
        if text(object, "OBJECT_TYPE") == Some(kind) && public.is_empty() {
            return Ok(());
        }
    }
    Err(DbError::SchemaNotReady)
}

#[cfg(test)]
#[path = "readiness_m5_tests.rs"]
mod m5_tests;

#[cfg(test)]
mod unified_catalog_tests {
    use super::catalog;

    #[test]
    fn embedded_unified_catalogs_load_and_validate() {
        assert!(catalog("media-multipart").is_ok());
        assert!(catalog("bookmark-collections").is_ok());
        assert!(catalog("post-revisions").is_ok());
        assert!(crate::chat_thread::load_catalog().is_some());
        assert!(crate::webrtc::history::load_catalog().is_some());
        assert!(catalog("ui-preferences").is_ok());
        assert!(catalog("group-post-bookmarks").is_ok());
        assert!(catalog("user-feedback").is_ok());
        let b31 = catalog("b31-persistence").unwrap();
        assert_eq!(b31["revision"], 4);
        assert_eq!(b31["feature"]["steps"].as_array().unwrap().len(), 18);
        assert_eq!(b31["migrationChecksums"].as_object().unwrap().len(), 127);
    }
}

#[cfg(test)]
mod b31_export_schema_tests {
    use super::*;

    #[test]
    fn d1_collects_export_columns_and_checks_only_the_current_status_predicate() {
        let catalog = catalog("b31-persistence").unwrap();
        let steps = catalog["feature"]["steps"].as_array().unwrap();
        let table = steps.iter().find(|s| s["name"] == "N_ACCOUNT_EXPORT_JOBS").unwrap();
        let checks = table["constraints"].as_array().unwrap();
        assert!(checks.iter().any(|c| c["name"] == "CK_EXPORT_JOBS_FORMAT"));
        assert!(!checks.iter().any(|c| c["name"] == "CK_EXPORT_JOBS_STATUS"));

        let d1 = json!({"feature":{"id":"b31-persistence","steps": &steps[14..]}});
        let mut reads = 0;
        let snapshot = collect_catalog_with(&d1, |sql, binds| {
            if sql.contains("SYS_CONTEXT") {
                return Ok(vec![json!({"USER_NAME":"NEKO","SCHEMA_NAME":"NEKO"})]);
            }
            if sql.contains("FROM user_tables") {
                return Ok(if binds["name"].as_str() == Some("N_ACCOUNT_EXPORT_JOBS") {
                    vec![json!({"NAME":"N_ACCOUNT_EXPORT_JOBS"})]
                } else {
                    vec![]
                });
            }
            if sql.contains("FROM user_tab_columns") {
                reads += 1;
                return Ok(vec![
                    json!({"COLUMN_NAME":"ATTEMPT_COUNT","DATA_TYPE":"NUMBER","DATA_PRECISION":"10",
                           "DATA_SCALE":"0","NULLABLE":"N","DATA_DEFAULT":"0 "}),
                    json!({"COLUMN_NAME":"LAST_ERROR_CODE","DATA_TYPE":"VARCHAR2","CHAR_LENGTH":64,"NULLABLE":"Y"}),
                    json!({"COLUMN_NAME":"FAILED_AT","DATA_TYPE":"TIMESTAMP(6)","NULLABLE":"Y"}),
                ]);
            }
            if sql.contains("FROM user_constraints") {
                return Ok(vec![
                    json!({"CONSTRAINT_NAME":"CK_EXPORT_JOBS_STATUS","CONSTRAINT_TYPE":"C",
                           "STATUS":"ENABLED","VALIDATED":"VALIDATED",
                           "SEARCH_CONDITION_VC":"STATUS IN ('failed','expired','ready','running','pending')"}),
                    json!({"CONSTRAINT_NAME":"SYS_C1","CONSTRAINT_TYPE":"C",
                           "SEARCH_CONDITION_VC":"\"STATUS\" IS NOT NULL"}),
                ]);
            }
            assert!(sql.contains("FROM user_cons_columns"));
            Ok(vec![json!({"CONSTRAINT_NAME":"SYS_C1","COLUMN_NAME":"STATUS"})])
        }).unwrap();
        assert_eq!(reads, 1);
        validate_catalog_snapshot(&snapshot, &d1).unwrap();

        for (index, key, wrong) in [
            (0usize, "DATA_DEFAULT", "1"),
            (1, "CHAR_LENGTH", "63"),
            (2, "NULLABLE", "N"),
        ] {
            let mut drift = snapshot.clone();
            drift["tables"]["N_ACCOUNT_EXPORT_JOBS"]["columns"][index][key] = json!(wrong);
            assert!(validate_catalog_snapshot(&drift, &d1).is_err());
        }
        for (key, wrong) in [
            ("CONSTRAINT_NAME", "OTHER"),
            ("STATUS", "DISABLED"),
            ("VALIDATED", "NOT VALIDATED"),
            ("SEARCH_CONDITION_VC", "status IN ('pending','running','ready','expired')"),
        ] {
            let mut drift = snapshot.clone();
            drift["tables"]["N_ACCOUNT_EXPORT_JOBS"]["constraints"][0][key] = json!(wrong);
            assert!(validate_catalog_snapshot(&drift, &d1).is_err());
        }
        let mut duplicate = snapshot;
        duplicate["tables"]["N_ACCOUNT_EXPORT_JOBS"]["constraints"].as_array_mut().unwrap()
            .push(json!({"CONSTRAINT_TYPE":"C","CONSTRAINT_NAME":"OTHER",
                         "SEARCH_CONDITION_VC":"status IN ('pending','running','ready','expired')"}));
        assert!(validate_catalog_snapshot(&duplicate, &d1).is_err());
    }
}

#[cfg(test)]
mod b31_index_tests {
    use super::*;

    #[test]
    fn embedded_index_directions_are_checked_against_oracle_expressions() {
        let spec = catalog("b31-persistence").unwrap();
        let indexes: Vec<_> = spec["feature"]["steps"].as_array().unwrap().iter()
            .filter(|step| step["kind"] == "index").collect();
        assert_eq!(indexes.len(), 5);
        assert_eq!(indexes.iter().filter(|step| step["directions"][1] == "DESC").count(), 2);
        let index = indexes.iter().find(|step| step["name"] == "IDX_ACCOUNT_EXPORT_JOBS_USER").unwrap();
        assert_eq!(index["columns"], json!(["USER_ID", "CREATED_AT"]));
        assert_eq!(index["directions"], json!(["ASC", "DESC"]));
        let only_index = json!({"feature":{"id":"b31-persistence","steps":[index]}});
        let mut snapshot = json!({
            "owner": {"user":"NEKO", "schema":"NEKO"}, "ledgerPresent":false, "tables":{},
            "indexes":{"IDX_ACCOUNT_EXPORT_JOBS_USER":{
                "TABLE_NAME":"N_ACCOUNT_EXPORT_JOBS", "UNIQUENESS":"NONUNIQUE", "STATUS":"VALID",
                "columns":[
                    {"COLUMN_NAME":"USER_ID", "DESCEND":"ASC"},
                    {"COLUMN_NAME":"SYS_NC00007$", "DESCEND":"DESC",
                     "COLUMN_EXPRESSION":"SYS_OP_DESCEND(\"CREATED_AT\")"}
                ]
            }}
        });
        assert!(validate_catalog_snapshot(&snapshot, &only_index).is_ok());
        snapshot["indexes"]["IDX_ACCOUNT_EXPORT_JOBS_USER"]["columns"][1]["COLUMN_EXPRESSION"] = json!("USER_ID");
        assert!(validate_catalog_snapshot(&snapshot, &only_index).is_err());
        snapshot["indexes"]["IDX_ACCOUNT_EXPORT_JOBS_USER"]["columns"][1] = json!({"COLUMN_NAME":"CREATED_AT","DESCEND":"ASC"});
        assert!(validate_catalog_snapshot(&snapshot, &only_index).is_err());
    }

    #[test]
    fn push_index_rejects_nonunique_or_per_account_keys() {
        let spec = catalog("b31-persistence").unwrap();
        let step = spec["feature"]["steps"].as_array().unwrap().iter()
            .find(|item| item["name"] == "UQ_PUSH_ENDPOINT").unwrap();
        let only = json!({"feature":{"id":"b31-persistence","steps":[step]}});
        let mut snapshot = json!({
            "owner":{"user":"NEKO","schema":"NEKO"}, "ledgerPresent":false, "tables":{},
            "indexes":{"UQ_PUSH_ENDPOINT":{
                "TABLE_NAME":"N_PUSH_SUBSCRIPTIONS", "UNIQUENESS":"UNIQUE", "STATUS":"VALID",
                "columns":[{"COLUMN_NAME":"ENDPOINT", "DESCEND":"ASC"}]
            }}
        });
        assert!(validate_catalog_snapshot(&snapshot, &only).is_ok());
        snapshot["indexes"]["UQ_PUSH_ENDPOINT"]["UNIQUENESS"] = json!("NONUNIQUE");
        assert!(validate_catalog_snapshot(&snapshot, &only).is_err());
        snapshot["indexes"]["UQ_PUSH_ENDPOINT"]["UNIQUENESS"] = json!("UNIQUE");
        snapshot["indexes"]["UQ_PUSH_ENDPOINT"]["columns"][0]["COLUMN_NAME"] = json!("USER_ID");
        assert!(validate_catalog_snapshot(&snapshot, &only).is_err());
    }

    #[test]
    fn feedback_and_group_bookmark_indexes_check_both_descending_columns() {
        for (feature, index, table, last) in [
            ("user-feedback", "IDX_USER_FEEDBACK_USER", "N_USER_FEEDBACK", "FEEDBACK_ID"),
            ("group-post-bookmarks", "IDX_GROUP_POST_BOOKMARKS_USER", "N_GROUP_POST_BOOKMARKS", "POST_ID"),
        ] {
            let spec = catalog(feature).unwrap();
            let step = spec["feature"]["steps"].as_array().unwrap().iter()
                .find(|item| item["name"] == index).unwrap();
            assert_eq!(step["columns"], json!(["USER_ID", "CREATED_AT", last]));
            assert_eq!(step["directions"], json!(["ASC", "DESC", "DESC"]));
            let only = json!({"feature":{"id":feature,"steps":[step]}});
            let mut snapshot = json!({
                "owner":{"user":"NEKO","schema":"NEKO"}, "ledgerPresent":false, "tables":{},
                "indexes":{}
            });
            snapshot["indexes"][index] = json!({
                "TABLE_NAME":table, "UNIQUENESS":"NONUNIQUE", "STATUS":"VALID",
                "columns":[
                    {"COLUMN_NAME":"USER_ID","DESCEND":"ASC"},
                    {"COLUMN_NAME":"SYS_NC00002$","DESCEND":"DESC","COLUMN_EXPRESSION":"SYS_OP_DESCEND(\"CREATED_AT\")"},
                    {"COLUMN_NAME":"SYS_NC00003$","DESCEND":"DESC","COLUMN_EXPRESSION":format!("SYS_OP_DESCEND(\"{last}\")")}
                ]
            });
            assert!(validate_catalog_snapshot(&snapshot, &only).is_ok());
            // Oracle can expose only one of the two DESC keys as SYS_OP_DESCEND.
            snapshot["indexes"][index]["columns"][2]["COLUMN_EXPRESSION"] = json!(format!("\"{last}\""));
            assert!(validate_catalog_snapshot(&snapshot, &only).is_ok());
            snapshot["indexes"][index]["columns"][2]["COLUMN_EXPRESSION"] = json!("\"USER_ID\"");
            assert!(validate_catalog_snapshot(&snapshot, &only).is_err());
            snapshot["indexes"][index]["columns"][2]["COLUMN_EXPRESSION"] = json!("USER_ID");
            assert!(validate_catalog_snapshot(&snapshot, &only).is_err());
        }
    }

    #[test]
    fn malformed_index_keys_are_not_silently_treated_as_ascending() {
        for raw in ["POST_ID", "POST_ID DESC EXTRA", "POST_ID SIDEWAYS"] {
            assert!(normalize_inline_index(&mut json!({"columns": [raw]})).is_err());
        }
    }
}
