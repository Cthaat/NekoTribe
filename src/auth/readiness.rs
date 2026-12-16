//! SELECT-only Nuxt-compatible metadata checks for native 2FA entry points.
//! All dictionary reads for one check use a single Oracle connection.
// 文件职责：实现纯只读（SELECT-only）的 Oracle 数据字典与迁移账本（N_SCHEMA_MIGRATIONS）Schema 就绪校验引擎，覆盖 2FA、媒体上传、AI 会话/技能、Passkey、GitHub OAuth、收藏夹、修订历史及 B2.2/B2.3 特性。
// 核心流程：catalog()/load_b22_catalog() 加载内嵌或经 SHA-256 白名单固定的外部特性契约并按需合成 B2.3 账本 -> collect_catalog_with() 在单连接上采集表/列/约束/序列/索引与账本记录 -> validate_catalog_snapshot() 按契约逐项核对结构与迁移校验和。
// 上下游交互：上游由各认证与业务模块的就绪检查入口（如 passkey_ready、github_oauth_ready、check_multipart、check_b22_catalog 等）调用；下游查询 Oracle user_* 与 all_synonyms 视图并与 readiness_b23 协作。
// 关键不变量：严禁执行任何 DDL/DML（query 含 SELECT 前缀断言）；外部契约覆写必须经过绝对路径、大小上限与固定 SHA-256 校验；严格记录模式额外验证无 PUBLIC 同义词遮蔽。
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

/// 从 Oracle 数据字典采集并序列化后的 Schema 元数据快照 JSON 类型别名。
pub type SchemaSnapshot = Value;

/// 按特性名称加载并校验对应 Schema 契约 JSON：支持内嵌契约及特定环境变量指向的受 SHA-256 白名单固定的外部契约，并在返回前叠加 B2.3 迁移账本合成。
fn catalog(feature: &str) -> Result<Value, SessionStoreError> {
    let supplied;
    let (content, expected_id, count) = match feature {
        "two-factor" => (
            include_str!("../../contracts/requirements/two-factor-schema-catalog.json"),
            "AUTH-2FA-SCHEMA-CATALOG",
            9,
        ),
        "media-multipart" => {
            use sha2::{Digest, Sha256};
            // 允许通过环境变量覆盖契约文件，但规范化换行后的 SHA-256 必须命中硬编码白名单。
            if let Some(path) = std::env::var_os("NEKOTRIBE_B13_SCHEMA_CATALOG") {
                supplied = std::fs::read_to_string(path)
                    .map_err(|_| SessionStoreError)?
                    .replace("\r\n", "\n");
                let digest = hex::encode(Sha256::digest(supplied.as_bytes()));
                if !matches!(
                    digest.as_str(),
                    "1b90dbb99f7e57b4a9c0baad20841750ad73927ea212ea2a1a54c8840868005a"
                        | "9fffb0e7430b1e16fb8d95eda47e314f0a0e81004dc97075f96f913c20821fa4"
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
        _ => return Err(SessionStoreError),
    };
    let mut value: Value = serde_json::from_str(content).map_err(|_| SessionStoreError)?;
    let revision = match feature { "ai-conversations" => 4, "media-multipart" => 2, _ => 1 };
    // 校验契约基础不变量（标识符、版本号、特性名、步骤数量及非空迁移校验和映射）。
    if value["id"] != expected_id
        || value["revision"] != revision
        || value["feature"]["id"] != feature
        || value["feature"]["steps"].as_array().map(Vec::len) != Some(count)
        || value["migrationChecksums"]
            .as_object()
            .is_none_or(|v| v.is_empty())
    {
        return Err(SessionStoreError);
    }
    super::readiness_b23::compose(&mut value)?;
    Ok(value)
}

/// 读取 JSON 对象中指定键的字符串值。
fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}
/// 将 JSON 整数、无小数浮点数或数字字符串解析为 `i64`（限制在 JS 安全整数范围内以兼容 Oracle 字典大数行）。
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
/// 读取 JSON 对象中指定键的数组引用。
fn array<'a>(value: &'a Value, key: &str) -> Option<&'a Vec<Value>> {
    value.get(key)?.as_array()
}

// 与 Nuxt 侧一致的 SQL 规范化逻辑：保留单引号字符串字面量原样，去除外部空白/双引号并统一大写。
// Matches Nuxt's normalization of SQL syntax while preserving quoted literals.
fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// 规范化 SQL 默认值、检查约束与索引表达式，消除 Oracle 数据字典格式化、冗余外层括号及 `IN(...)` 字面量顺序差异。
fn normalized(value: Option<&str>) -> String {
    let mut result = String::new();
    let mut chars = value.unwrap_or("").chars().peekable();
    let mut quoted = false;
    // 第一阶段：扫描字符流，单引号内原样保留（含 '' 转义），引号外移除空白与双引号并转为大写。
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
    // 第二阶段：循环剥离包裹整个表达式的最外层成对冗余括号（注意避开 `(a)AND(b)` 这类提前闭合的情况）。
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
    // 第三阶段：对由纯字面量组成的 `COL IN (...)` 表达式去重并按字典序重排成员，屏蔽 Oracle 改写顺序差异。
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

/// 将 JSON 标量值（默认值字段）统一转换为规范化 SQL 表达式文本。
fn normalized_json(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => Some(normalized(None)),
        Some(Value::String(value)) => Some(normalized(Some(value))),
        Some(Value::Number(value)) => Some(normalized(Some(&value.to_string()))),
        Some(Value::Bool(value)) => Some(normalized(Some(if *value { "true" } else { "false" }))),
        _ => None,
    }
}

/// 比对单个表列的实际 Oracle 字典定义与契约期望：校验可空性、默认值以及 `NUMBER`/`VARCHAR2`/`TIMESTAMP` 等类型参数。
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
        // 根据契约指定的语义单位（B 字节 / C 字符）选择对应的 Oracle 长度字段比对。
        let unit = text(expected, "charUsed");
        let length_key = if unit == Some("B") { "DATA_LENGTH" } else { "CHAR_LENGTH" };
        return text(actual, "DATA_TYPE") == Some("VARCHAR2")
            && inner.parse::<i64>().ok() == actual.get(length_key).and_then(number)
            && unit.is_none_or(|unit| text(actual, "CHAR_USED") == Some(unit));
    }
    // Oracle 字典中未指明精度的 TIMESTAMP 默认表现为 TIMESTAMP(6)。
    text(actual, "DATA_TYPE")
        == Some(if kind == "TIMESTAMP" {
            "TIMESTAMP(6)"
        } else {
            kind
        })
}

/// 比对单条约束：必须处于 `ENABLED` + `VALIDATED` 状态；检查约束比对规范化表达式，外键额外校验引用表/列与删除策略。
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
        return normalized(text(actual, "SEARCH_CONDITION_VC"))
            == normalized(text(expected, "expression"));
    }
    if expected.get("columns") != actual.get("columns") {
        return false;
    }
    kind != "R"
        || (expected.get("referencedTable") == actual.get("REFERENCED_TABLE")
            && expected.get("deleteRule") == actual.get("DELETE_RULE")
            && expected.get("referencedColumns") == actual.get("referencedColumns"))
}

/// 宽松表结构校验：确认契约声明的所有列与约束在实际表中均存在且定义匹配（允许表含额外列或约束）。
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

/// 严格表结构校验（用于 `requiresRecorded` 对象及账本表）：要求列数完全一致，所有非隐式 `NOT NULL` 约束均不可延迟且与契约一一精确对应。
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
        // 跳过 Oracle 为 NOT NULL 列自动生成的隐式检查约束（`<COLUMN> IS NOT NULL`）。
        if text(key, "CONSTRAINT_TYPE") == Some("C") {
            let condition = normalized(text(key, "SEARCH_CONDITION_VC"));
            if columns.iter().any(|column| {
                column["nullable"] == false && text(column, "name")
                    .is_some_and(|name| condition == format!("{name}ISNOTNULL"))
            }) {
                continue;
            }
        }
        // 业务表额外要求约束名精确匹配，迁移账本表仅按约束定义匹配以兼容历史命名。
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

/// 校验默认 `two-factor` 特性的数据库快照。
pub fn validate_snapshot(snapshot: &SchemaSnapshot) -> Result<(), SessionStoreError> {
    validate_feature_snapshot(snapshot, "two-factor")
}
/// 按特性名加载对应契约并校验给定数据库元数据快照。
pub fn validate_feature_snapshot(
    snapshot: &SchemaSnapshot,
    feature_name: &str,
) -> Result<(), SessionStoreError> {
    validate_catalog_snapshot(snapshot, &catalog(feature_name)?)
}

/// 核心快照校验器：核验连接归属 Schema、迁移账本结构与校验和，并逐一验证契约步骤中的表、列、序列与索引元数据。
fn validate_catalog_snapshot(
    snapshot: &SchemaSnapshot,
    spec: &Value,
) -> Result<(), SessionStoreError> {
    // 要求当前登录用户与 CURRENT_SCHEMA 一致，避免误把其他 Schema 对象当成本地就绪。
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
    // 若数据库存在迁移账本表，则校验其表结构并确保所有已记录迁移步骤的 CHECKSUM 与契约一致。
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
        // 标记为 requiresRecorded 的步骤不仅需要物理对象就绪，还必须在账本中有对应 STEP_ID 记录。
        if recorded
            && (!ledger || !array(snapshot, "records").is_some_and(|rows| {
                rows.iter().any(|row| row["STEP_ID"] == step["id"])
            }))
        {
            return Err(SessionStoreError);
        }
        match text(step, "kind") {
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
                if (recorded && (text(actual, "TABLE_OWNER") != Some(user)
                    || text(actual, "VISIBILITY") != Some("VISIBLE")
                    || !matches!(text(actual, "INDEX_TYPE"), Some("NORMAL" | "FUNCTION-BASED NORMAL"))
                    || text(actual, "FUNCIDX_STATUS") == Some("DISABLED")))
                    || text(actual, "TABLE_NAME") != text(step, "table")
                    || text(actual, "UNIQUENESS") != Some("NONUNIQUE")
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
                            // Oracle 降序索引会生成 SYS_NCxxxxx$ 隐藏虚拟列，其真实列名记录在 COLUMN_EXPRESSION 中。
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

/// 在单一 Oracle 连接上执行只读 `SELECT` 查询并将结果行序列化为 JSON 数组。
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
/// 构造单字符串参数的命名绑定映射。
fn bind(key: &str, value: &str) -> BindMap {
    BTreeMap::from([(key.to_owned(), DbValue::String(value.to_owned()))])
}

/// Collects only public Oracle dictionary metadata and ledger checksums; no DDL.
/// 采集默认 `two-factor` 特性的数据字典快照。
pub(crate) fn collect_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("two-factor", |sql, binds| query(connection, sql, binds))
}
/// 轻量检查 `N_MEDIA_ASSETS` 表的 `BLURHASH` 与 `MEDIUM_STORAGE_KEY` 预览列是否就绪。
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

/// 校验 `N_MEDIA_ASSETS.ACCESS_SCOPE` 列及其取值检查约束（`public`/`chat`/`post`）是否就绪。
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

/// 采集并校验分片上传（`media-multipart`）特性 Schema 就绪态。
pub(crate) fn check_multipart(conn: &::oracle::Connection) -> Result<(), DbError> {
    let snapshot=collect_feature_with("media-multipart", |sql, binds| query(conn,sql,binds))?;
    validate_feature_snapshot(&snapshot,"media-multipart").map_err(|_|DbError::SchemaNotReady)
}
/// 采集基础媒体（`media`）特性的数据字典快照。
pub(crate) fn collect_media_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("media", |sql, binds| query(connection, sql, binds))
}
/// 采集用户设置（`user-settings`）特性的数据字典快照。
pub(crate) fn collect_user_settings_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("user-settings", |sql, binds| query(connection, sql, binds))
}
/// 采集 AI 会话（`ai-conversations`）特性的数据字典快照。
pub(crate) fn collect_ai_conversation_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("ai-conversations", |sql, binds| {
        query(connection, sql, binds)
    })
}

/// 采集 AI 技能（`ai-skills`）特性的数据字典快照。
pub(crate) fn collect_ai_skill_snapshot(
    connection: &::oracle::Connection,
) -> Result<Value, DbError> {
    collect_feature_with("ai-skills", |sql, binds| query(connection, sql, binds))
}

/// 采集用户自定义 AI 提供商（`ai-user-provider`）特性的数据字典快照。
pub(crate) fn collect_ai_user_provider_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("ai-user-provider", |sql, binds| query(connection, sql, binds))
}

/// 采集私信扩展（`direct-message-extras`）特性的数据字典快照。
pub(crate) fn collect_direct_extras_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("direct-message-extras", |sql, binds| query(connection, sql, binds))
}

/// 采集个人主页置顶帖（`profile-pinned-post`）特性的数据字典快照。
pub(crate) fn collect_profile_pin_snapshot(connection: &::oracle::Connection) -> Result<Value, DbError> {
    collect_feature_with("profile-pinned-post", |sql, binds| query(connection, sql, binds))
}

/// 检查 Passkey 认证表与迁移记录是否完全就绪。
pub(crate) fn passkey_ready(connection: &::oracle::Connection) -> bool {
    collect_feature_with("passkey-auth", |sql, binds| query(connection, sql, binds))
        .is_ok_and(|snapshot| validate_feature_snapshot(&snapshot, "passkey-auth").is_ok())
}

/// 检查 GitHub OAuth 流程与绑定表是否完全就绪。
pub(crate) fn github_oauth_ready(connection: &::oracle::Connection) -> bool {
    collect_feature_with("github-oauth", |sql, binds| query(connection, sql, binds))
        .is_ok_and(|snapshot| validate_feature_snapshot(&snapshot, "github-oauth").is_ok())
}

/// 校验收藏夹（`bookmark-collections`）特性 Schema 就绪态。
pub(crate) fn check_bookmark_collections(connection: &::oracle::Connection) -> Result<(), DbError> {
    let snapshot = collect_feature_with("bookmark-collections", |sql, binds| query(connection, sql, binds))
        .map_err(|_| DbError::SchemaNotReady)?;
    validate_feature_snapshot(&snapshot, "bookmark-collections").map_err(|_| DbError::SchemaNotReady)
}

/// 校验帖子修订历史（`post-revisions`）特性 Schema 就绪态。
pub(crate) fn check_post_revisions(connection: &::oracle::Connection) -> Result<(), DbError> {
    let snapshot = collect_feature_with("post-revisions", |sql, binds| query(connection, sql, binds))
        .map_err(|_| DbError::SchemaNotReady)?;
    validate_feature_snapshot(&snapshot, "post-revisions").map_err(|_| DbError::SchemaNotReady)
}

/// Collects an Oracle dictionary snapshot through an injected SELECT executor.
/// 使用外部注入的只读 `SELECT` 执行器采集 `two-factor` 数据字典快照（便于单元测试）。
pub fn collect_with<F>(read: F) -> Result<Value, DbError>
where
    F: FnMut(&'static str, BindMap) -> Result<Vec<Value>, DbError>,
{
    collect_feature_with("two-factor", read)
}
/// 使用外部注入的只读 `SELECT` 执行器按特性名采集数据字典快照。
pub fn collect_feature_with<F>(feature: &str, read: F) -> Result<Value, DbError>
where
    F: FnMut(&'static str, BindMap) -> Result<Vec<Value>, DbError>,
{
    let spec = catalog(feature).map_err(|_| DbError::SchemaNotReady)?;
    collect_catalog_with(&spec, read)
}

/// 加载 B2.2 特性 Schema 契约（支持受白名单摘要固定的外部覆写文件与合并账本 `NEKOTRIBE_B22_COMBINED_LEDGER`），并叠加 B2.3 账本合成。
pub(crate) fn load_b22_catalog(env: &str, digests: &[&str], embedded: &str) -> Option<Value> {
    use sha2::{Digest, Sha256};
    use std::{fs::File, io::Read, path::PathBuf};

    // 仅允许读取绝对路径且不超过 512 KiB 的本地契约文件，防止路径歧义与内存膨胀。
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
    // 可选叠加 B2.2 联合迁移账本：校验精确条目数（80）与规范排序摘要匹配 PIN，且须完全覆盖原契约的校验和。
    if let Some(path) = std::env::var_os("NEKOTRIBE_B22_COMBINED_LEDGER") {
        const PIN: &str = "a42ea01611d3ff00c3bc666242b2785999c1b273ff574a4211d5d5541c6705d3";
        let combined: Value = serde_json::from_slice(&load(PathBuf::from(path))?).ok()?;
        let checksums: BTreeMap<String, String> =
            serde_json::from_value(combined.get("migrationChecksums")?.clone()).ok()?;
        let mut hash = Sha256::new();
        for (id, checksum) in &checksums {
            hash.update(format!("{id}\t{checksum}\n"));
        }
        if checksums.len() != 80 || format!("{:x}", hash.finalize()) != PIN {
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

/// 校验聊天子串（`chat-threads`）特性 Schema 就绪态。
pub(crate) fn check_chat_threads(
    connection: &::oracle::Connection,
    spec: &Value,
) -> Result<(), DbError> {
    check_b22_catalog(connection, spec)
}

/// 通用 B2.2/B2.3 契约就绪校验：强制要求迁移账本存在且契约所有步骤均已在账本登记，再执行完整元数据校验。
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

/// 根据契约清单从 Oracle 数据字典采集完整只读快照：依次核验 Schema 身份、严格对象无遮蔽、表/列/约束、账本记录、序列及索引（含降序表达式）。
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
            Some("table" | "column") => {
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
    // 任一步骤要求严格登记时，先确认账本表与受控对象均真实归属当前用户且未被 PUBLIC 同义词遮蔽。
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
        // 按约束名将约束元数据与有序关联列/外键引用列组装成嵌套结构。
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
            // 严格模式下补充采集降序索引列对应的函数表达式（user_ind_expressions），供校验器还原隐藏列名。
            if strict {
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

/// 证明指定对象在 `user_objects` 中唯一存在且类型精确匹配，同时不存在同名 `PUBLIC` 同义词以防对象名解析劫持。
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

// 验证所有内嵌统一契约均可正常加载并通过结构自检的单元测试。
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
    }
}
