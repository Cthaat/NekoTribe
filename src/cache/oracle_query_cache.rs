// Oracle SQL 查询结果缓存策略与键构建模块。
// 提供 SQL 可缓存性/写语句/缓存中性心跳写操作识别、SQL 表名引用提取、业务领域标签推导，
// 以及融合 SQL、绑定变量、执行选项、观看者与标签版本的确定性 Redis 键构造。
// 安全不变量：排除带副作用（`nextval`）、行级锁（`FOR UPDATE`）及涉及密码/令牌/会话表的敏感 SQL。

use std::collections::{BTreeMap, BTreeSet};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::cache::tags::{
    normalize_key_part, sha256_hex, ORACLE_QUERY_CACHE_HIT_PREFIX, ORACLE_QUERY_CACHE_PREFIX,
    ORACLE_QUERY_CACHE_SCHEMA_VERSION,
};

/// 构造完成的 Oracle 查询缓存键三元组。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltOracleQueryCacheKey {
    /// 存放查询结果集的完整 Redis 键（含首表可读标签与哈希摘要）。
    pub key: String,
    /// 独立记录该查询缓存命中次数的 Redis 计数键。
    pub hit_key: String,
    /// 基于规范化 SQL、绑定参数、选项、观看者及标签版本计算的 SHA-256 标识。
    pub cache_id: String,
}

/// 唯一标识一次 Oracle 查询缓存请求的上下文信息。
#[derive(Debug, Clone, Copy)]
pub struct OracleQueryCacheIdentity<'a> {
    /// 原始 SQL 文本（构键时压缩空白，但保留原始大小写语义）。
    pub sql: &'a str,
    /// 按键名有序排列的命名绑定参数映射。
    pub binds: &'a BTreeMap<String, Value>,
    /// 查询执行选项（如分页、行格式等影响结果集的附加参数）。
    pub options: &'a Value,
    /// 当前观看者用户 ID，用于隔离个体可见性结果。
    pub viewer_id: Option<i64>,
    /// 本次查询关联标签的版本号快照，标签更新即映射到新键触发逻辑失效。
    pub tag_versions: &'a BTreeMap<String, String>,
}

/// 供确定性 JSON 序列化后计算 SHA-256 的内部查询身份结构。
#[derive(Debug, Serialize)]
struct SerializableOracleCacheIdentity<'a> {
    schema: &'static str,
    sql: String,
    binds: &'a BTreeMap<String, Value>,
    options: &'a Value,
    viewer_id: Option<i64>,
    tag_versions: &'a BTreeMap<String, String>,
}

/// 判断 SQL 是否为允许缓存的只读查询。
///
/// 仅允许 `SELECT` 或 `WITH`（CTE）开头，且不含序列推进（`nextval`）、悲观锁（`FOR UPDATE`）或敏感凭据/会话字段。
pub fn is_cacheable_select_sql(sql: &str) -> bool {
    let normalized = normalized_sql_for_match(sql);
    (normalized.starts_with("select ") || normalized.starts_with("with "))
        && !Regex::new(r"\bnextval\b").unwrap().is_match(&normalized)
        && !Regex::new(r"\bfor\s+update\b")
            .unwrap()
            .is_match(&normalized)
        && !is_sensitive_sql(&normalized)
}

/// 判断 SQL 是否为会修改数据库状态的写操作（含 `INSERT`/`UPDATE`/`DELETE`/`MERGE` 及 PL/SQL `BEGIN` 块）。
pub fn is_mutating_sql(sql: &str) -> bool {
    Regex::new(r"^(insert|update|delete|merge|begin)\b")
        .unwrap()
        .is_match(&normalized_sql_for_match(sql))
}

/// 识别缓存中性的会话活跃时间刷新 SQL，避免高频心跳更新反复清空业务查询缓存。
///
/// 仅当更新 `n_auth_sessions` / `n_user_sessions` 的 `last_accessed_at` 且不包含 `revoked_at` 吊销操作时返回 `true`。
pub fn is_cache_neutral_mutation_sql(sql: &str) -> bool {
    let normalized = normalized_sql_for_match(sql);
    (normalized.contains("update n_auth_sessions") || normalized.contains("update n_user_sessions"))
        && normalized.contains("last_accessed_at")
        && !normalized.contains("revoked_at")
}

/// 从 SQL 文本中提取所有引用的规范化表名（去重且按字典序排序）。
///
/// 覆盖 `FROM`、`JOIN`、`UPDATE`、`INSERT INTO`、`DELETE FROM` 与 `MERGE INTO` 六类表引用子句。
pub fn table_refs(sql: &str) -> Vec<String> {
    let normalized = normalized_sql_for_match(sql);
    let patterns = [
        r#"\bfrom\s+([a-z0-9_$#\."]+)"#,
        r#"\bjoin\s+([a-z0-9_$#\."]+)"#,
        r#"\bupdate\s+([a-z0-9_$#\."]+)"#,
        r#"\binsert\s+into\s+([a-z0-9_$#\."]+)"#,
        r#"\bdelete\s+from\s+([a-z0-9_$#\."]+)"#,
        r#"\bmerge\s+into\s+([a-z0-9_$#\."]+)"#,
    ];
    let mut refs = BTreeSet::new();

    for pattern in patterns {
        let regex = Regex::new(pattern).unwrap();
        for capture in regex.captures_iter(&normalized) {
            if let Some(value) = capture.get(1) {
                refs.insert(normalize_table_name(value.as_str()));
            }
        }
    }

    refs.into_iter().collect()
}

/// 根据 SQL 文本、提取出的表名及观看者身份推导缓存标签集。
///
/// 包含全局 `oracle` 标签、各表级 `table:{name}` 标签、按关键词匹配的业务领域标签以及 `viewer` 维度标签。
pub fn tags_for_sql(sql: &str, viewer_id: Option<i64>) -> Vec<String> {
    let normalized = normalized_sql_for_match(sql);
    let tables = table_refs(sql);
    // 将规范化 SQL 与表名拼接后统一做领域关键词匹配，确保表名与字段名均能触发对应领域标签。
    let joined = format!("{} {}", normalized, tables.join(" "));
    let mut tags = BTreeSet::from(["oracle".to_string()]);

    for table in &tables {
        tags.insert(normalize_key_part(&format!("table:{table}")));
    }

    // 按业务域关键词补充跨表级联失效标签。
    if Regex::new(r"tweet|post|timeline|bookmark|like|reply|retweet")
        .unwrap()
        .is_match(&joined)
    {
        add_tags(&mut tags, ["posts", "tweets", "users", "tags", "media"]);
    }
    if joined.contains("comment") {
        add_tags(&mut tags, ["comments", "posts", "users"]);
    }
    if Regex::new(r"user|follow|block|mute")
        .unwrap()
        .is_match(&joined)
    {
        add_tags(&mut tags, ["users"]);
    }
    if Regex::new(r"group|member|invite|audit")
        .unwrap()
        .is_match(&joined)
    {
        add_tags(&mut tags, ["groups"]);
    }
    if joined.contains("notification") {
        add_tags(&mut tags, ["notifications"]);
    }
    if Regex::new(r"chat|channel|message|conversation|reaction")
        .unwrap()
        .is_match(&joined)
    {
        add_tags(&mut tags, ["chat", "groups"]);
    }
    if joined.contains("moderation") || joined.contains("report") || joined.contains("appeal") {
        add_tags(&mut tags, ["moderation", "posts", "users"]);
    }

    // 绑定观看者维度标签，防止不同用户权限下的同类查询互相污染。
    match viewer_id {
        Some(viewer_id) => {
            tags.insert(normalize_key_part(&format!("viewer:{viewer_id}")));
        }
        None => {
            tags.insert("viewer:anonymous".to_string());
        }
    }

    tags.into_iter().collect()
}

/// 根据 `OracleQueryCacheIdentity` 构造确定性的 Redis 查询缓存键、命中计数键与 `cache_id`。
pub fn build_oracle_query_cache_key(
    identity: OracleQueryCacheIdentity<'_>,
) -> BuiltOracleQueryCacheKey {
    let serializable = SerializableOracleCacheIdentity {
        schema: ORACLE_QUERY_CACHE_SCHEMA_VERSION,
        sql: normalize_sql(identity.sql),
        binds: identity.binds,
        options: identity.options,
        viewer_id: identity.viewer_id,
        tag_versions: identity.tag_versions,
    };
    let cache_id = sha256_hex(
        &serde_json::to_string(&serializable).expect("oracle query cache identity serializes"),
    );
    // 选取排序后的首张引用表作为键名中的可读诊断标签，未提取到表名时回退为 `oracle`。
    let label = table_refs(identity.sql)
        .first()
        .map(|table| normalize_key_part(table))
        .unwrap_or_else(|| "oracle".to_string());

    BuiltOracleQueryCacheKey {
        key: format!("{ORACLE_QUERY_CACHE_PREFIX}:oracle:{label}:{cache_id}"),
        hit_key: format!("{ORACLE_QUERY_CACHE_HIT_PREFIX}:oracle:{cache_id}"),
        cache_id,
    }
}

/// 去除首尾空白并将 SQL 内连续空白折叠为单个空格，用于规范化缓存键输入。
fn normalize_sql(sql: &str) -> String {
    Regex::new(r"\s+")
        .unwrap()
        .replace_all(sql.trim(), " ")
        .to_string()
}

/// 循环剥离 SQL 开头连续出现的 `--` 单行注释与 `/* ... */` 块注释，防止前导注释干扰语句类型识别。
fn strip_leading_sql_comments(sql: &str) -> String {
    let line_comment = Regex::new(r"(?s)^\s*--[^\n\r]*(?:\r?\n|$)").unwrap();
    let block_comment = Regex::new(r"(?s)^\s*/\*.*?\*/").unwrap();
    let mut current = sql.trim().to_string();

    // 交替剥离单行与块注释直到收敛，兼容混合嵌套顺序的前导注释。
    loop {
        let next = block_comment
            .replace(&line_comment.replace(&current, ""), "")
            .trim()
            .to_string();
        if next == current {
            return current;
        }
        current = next;
    }
}

/// 生成用于规则匹配的规范化 SQL：剥离前导注释、折叠空白并统一转为 ASCII 小写。
fn normalized_sql_for_match(sql: &str) -> String {
    normalize_sql(&strip_leading_sql_comments(sql)).to_ascii_lowercase()
}

/// 检查规范化后的 SQL 是否触及密码哈希、令牌、验证码或会话表等敏感凭据数据。
fn is_sensitive_sql(normalized: &str) -> bool {
    [
        "password_hash",
        "access_token",
        "refresh_token",
        "access_jti",
        "refresh_jti",
        "verification_code",
        "n_auth_sessions",
        "n_user_sessions",
        "sessions",
    ]
    .iter()
    .any(|token| normalized.contains(token))
}

/// 规范化表标识符：剔除双引号、剥离 `schema.` 前缀仅保留纯表名并转小写。
fn normalize_table_name(input: &str) -> String {
    input
        .trim_matches('"')
        .rsplit('.')
        .next()
        .unwrap_or(input)
        .to_ascii_lowercase()
}

/// 批量标准化并写入标签集合。
fn add_tags<const N: usize>(tags: &mut BTreeSet<String>, values: [&str; N]) {
    for value in values {
        tags.insert(normalize_key_part(value));
    }
}
