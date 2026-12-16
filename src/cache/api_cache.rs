// API 响应缓存策略与键构建模块（面向 `/api/v2/` HTTP 接口）。
// 负责判定请求可缓存性、写操作成功后的失效触发条件、按资源域分层的 TTL 策略、
// 基于路径与观看者的缓存标签推导，以及融合标签版本号的确定性 Redis 缓存键构造。
// 上下游依赖：`crate::cache::tags` 提供键前缀、版本号与 SHA-256 工具，供缓存中间件/服务层调用。

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;

use crate::cache::tags::{
    normalize_key_part, sha256_hex, API_CACHE_HIT_PREFIX, API_CACHE_PREFIX,
    API_CACHE_SCHEMA_VERSION,
};

/// 单个 API 路径的缓存存活时间策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheTtlPolicy {
    /// 默认写入缓存的 TTL（秒）。
    pub ttl_seconds: u64,
    /// 允许自适应延长或客户端容忍的最大 TTL 上限（秒）。
    pub max_ttl_seconds: u64,
}

/// 构造完成的 API 缓存键三元组。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltCacheKey {
    /// 存放响应体的完整 Redis 键（包含可读路径标签与哈希摘要）。
    pub key: String,
    /// 独立记录该缓存项命中次数的 Redis 计数键。
    pub hit_key: String,
    /// 基于请求身份与标签版本快照计算的 SHA-256 十六进制标识。
    pub cache_id: String,
}

/// 唯一标识一次可缓存 API 请求的逻辑输入集合。
#[derive(Debug, Clone, Copy)]
pub struct ApiCacheIdentity<'a> {
    /// 缓存命名空间（如服务或后端名称），用于隔离不同来源的响应结构。
    pub namespace: &'a str,
    /// HTTP 方法（构建时会统一转为大写）。
    pub method: &'a str,
    /// 请求路径（以 `/api/v2/` 开头）。
    pub path: &'a str,
    /// 原始查询字符串（构建时会规范化排序以消除参数顺序差异）。
    pub query: &'a str,
    /// 当前观看者用户 ID；匿名请求为 `None`。
    pub user_id: Option<i64>,
    /// 本次请求关联标签的当前版本号映射；任意标签版本递增即自动产生新缓存键实现逻辑失效。
    pub tag_versions: &'a BTreeMap<String, String>,
}

/// 用于确定性 JSON 序列化并计算 `cache_id` 的内部规范结构。
#[derive(Debug, Serialize)]
struct SerializableApiCacheIdentity<'a> {
    schema: &'static str,
    namespace: &'a str,
    method: String,
    path: &'a str,
    query: String,
    scope: String,
    tag_versions: &'a BTreeMap<String, String>,
}

/// 判断给定 HTTP 方法与路径是否允许走 API 响应缓存。
///
/// 仅放行 `/api/v2/` 下的 `GET` 请求，并显式排除 OTP、2FA 等敏感认证路径。
pub fn is_cacheable_request(method: &str, path: &str) -> bool {
    method.eq_ignore_ascii_case("GET")
        && path.starts_with("/api/v2/")
        && !is_sensitive_api_path(method, path)
}

/// 判断一次成功的写操作是否应当触发对应资源标签的缓存版本号递增（级联失效）。
///
/// 仅针对 `/api/v2/` 下的非只读方法（排除 `GET`/`HEAD`/`OPTIONS`），并跳过缓存中性的认证续期/OTP 操作。
pub fn should_invalidate_after_success(method: &str, path: &str) -> bool {
    let method = method.to_ascii_uppercase();
    !matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS")
        && path.starts_with("/api/v2/")
        && !is_cache_neutral_mutation(method.as_str(), path)
}

/// 根据 `/api/v2/` 路径语义返回分层缓存 TTL 策略。
pub fn ttl_policy_for_path(path: &str) -> CacheTtlPolicy {
    let segments = path_segments(path);
    let root = segments.first().map(String::as_str);
    let second = segments.get(1).map(String::as_str);
    let third = segments.get(2).map(String::as_str);

    // 实时性要求最高的聊天、通知与会话列表采用最短 TTL（20s / 上限 120s）。
    if matches!(root, Some("chat" | "notifications"))
        || (root == Some("auth") && second == Some("sessions"))
    {
        return CacheTtlPolicy {
            ttl_seconds: 20,
            max_ttl_seconds: 120,
        };
    }

    // 审核管理视图变更相对频繁，采用中等偏短 TTL（45s / 上限 240s）。
    if root == Some("moderation") {
        return CacheTtlPolicy {
            ttl_seconds: 45,
            max_ttl_seconds: 240,
        };
    }

    // 热门榜单类聚合查询计算开销大且允许短暂延迟，给予较长 TTL（300s / 上限 900s）。
    if (root == Some("posts") && second == Some("trending"))
        || (root == Some("groups") && second == Some("popular"))
        || (root == Some("tags") && second == Some("trending"))
    {
        return CacheTtlPolicy {
            ttl_seconds: 300,
            max_ttl_seconds: 900,
        };
    }

    // 单个数字 ID 资源详情（如 `/posts/123`、`/groups/45`、`/users/7`）读多写少，采用 120s / 600s。
    if matches!(root, Some("posts" | "groups" | "users"))
        && second.is_some_and(is_numeric_segment)
        && third.is_none()
    {
        return CacheTtlPolicy {
            ttl_seconds: 120,
            max_ttl_seconds: 600,
        };
    }

    // 其他常规接口兜底策略（60s / 上限 300s）。
    CacheTtlPolicy {
        ttl_seconds: 60,
        max_ttl_seconds: 300,
    }
}

/// 根据 API 路径与观看者身份推导关联的规范化缓存标签集合（去重且按字典序排序）。
///
/// 读路径用于拉取标签版本号拼装缓存键，写路径用于按相同标签集递增版本号以触发精准级联失效。
pub fn tags_for_path(path: &str, user_id: Option<i64>) -> Vec<String> {
    let segments = path_segments(path);
    let root = segments.first().map(String::as_str).unwrap_or("v2");
    let second = segments.get(1).map(String::as_str);
    let third = segments.get(2).map(String::as_str);
    let fourth = segments.get(3).map(String::as_str);
    let mut tags = BTreeSet::new();

    // 始终附带观看者维度标签，确保个体化写操作或视图权限变更可按用户维度精准失效。
    add_viewer_tag(&mut tags, user_id);

    match root {
        "posts" => {
            add_tags(&mut tags, ["posts", "users", "tags"]);
            // 数字段识别单帖实体及其子资源（如评论列表），生成细粒度实体标签。
            if second.is_some_and(is_numeric_segment) {
                add_tag(&mut tags, format!("post:{}", second.unwrap_or_default()));
                if let Some(third) = third {
                    add_tag(
                        &mut tags,
                        format!("post:{}:{third}", second.unwrap_or_default()),
                    );
                    if third == "comments" {
                        add_tag(&mut tags, "comments");
                    }
                }
            }
            if second == Some("trending") {
                add_tag(&mut tags, "trending");
            }
        }
        "comments" => add_tags(&mut tags, ["posts", "comments", "users"]),
        "users" => {
            add_tag(&mut tags, "users");
            // `/users/me/...` 映射到当前登录用户自身实体与账户标签，并根据子资源追加关联域标签。
            if second == Some("me") {
                add_tags(&mut tags, ["account", "users"]);
                if let Some(user_id) = user_id {
                    add_tag(&mut tags, format!("user:{user_id}"));
                }
                if matches!(third, Some("posts" | "bookmarks")) {
                    add_tag(&mut tags, "posts");
                }
                if third == Some("groups") {
                    add_tag(&mut tags, "groups");
                }
            } else if second.is_some_and(is_numeric_segment) {
                add_tag(&mut tags, format!("user:{}", second.unwrap_or_default()));
            }
        }
        "groups" => {
            add_tags(&mut tags, ["groups", "users"]);
            if second.is_some_and(is_numeric_segment) {
                add_tag(&mut tags, format!("group:{}", second.unwrap_or_default()));
            }
            if segments.iter().any(|segment| segment == "posts") {
                add_tag(&mut tags, "posts");
            }
            // 形如 `/groups/{gid}/posts/{pid}` 时，第 4 段数字映射为群组帖实体标签。
            if fourth.is_some_and(is_numeric_segment) {
                add_tag(
                    &mut tags,
                    format!("group-post:{}", fourth.unwrap_or_default()),
                );
            }
        }
        "chat" => add_tags(&mut tags, ["chat", "groups"]),
        "notifications" => add_tags(&mut tags, ["notifications", "users"]),
        "moderation" | "reports" => add_tags(&mut tags, ["moderation", "posts", "users", "groups"]),
        "tags" => add_tags(&mut tags, ["tags", "posts"]),
        "media" => add_tags(&mut tags, ["media", "posts", "users"]),
        "auth" => add_tag(&mut tags, "auth"),
        other => add_tag(&mut tags, other),
    }

    tags.into_iter().collect()
}

/// 根据 `ApiCacheIdentity` 构造确定性的 Redis 缓存键、命中计数键与 SHA-256 `cache_id`。
pub fn build_api_cache_key(identity: ApiCacheIdentity<'_>) -> BuiltCacheKey {
    // 通过 scope 将登录态用户缓存与匿名缓存完全隔离，杜绝个性化响应串读。
    let scope = identity
        .user_id
        .map(|id| format!("user:{id}"))
        .unwrap_or_else(|| "anonymous".to_string());
    let serializable = SerializableApiCacheIdentity {
        schema: API_CACHE_SCHEMA_VERSION,
        namespace: identity.namespace,
        method: identity.method.to_ascii_uppercase(),
        path: identity.path,
        query: canonical_query(identity.query),
        scope,
        tag_versions: identity.tag_versions,
    };
    let cache_id =
        sha256_hex(&serde_json::to_string(&serializable).expect("api cache identity serializes"));
    // 提取标准化路径片段并截断至 80 字符嵌入键名，便于在 Redis 中直接识别来源接口。
    let label = normalize_key_part(identity.path.trim_start_matches("/api/v2/"));

    BuiltCacheKey {
        key: format!(
            "{API_CACHE_PREFIX}:{}:{}:{}",
            identity.namespace,
            label.chars().take(80).collect::<String>(),
            cache_id
        ),
        hit_key: format!(
            "{}:{}:{}",
            API_CACHE_HIT_PREFIX, identity.namespace, cache_id
        ),
        cache_id,
    }
}

/// 规范化查询字符串：拆分为 `key=value` 对、剔除空项并按字典序重排，消除参数顺序差异导致的缓存分裂。
fn canonical_query(query: &str) -> String {
    let mut pairs = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let mut parts = pair.splitn(2, '=');
            (
                parts.next().unwrap_or_default().to_string(),
                parts.next().unwrap_or_default().to_string(),
            )
        })
        .collect::<Vec<_>>();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// 判定是否为禁止缓存的敏感认证接口（OTP、二步验证挑战及当前令牌续期）。
fn is_sensitive_api_path(method: &str, path: &str) -> bool {
    let method = method.to_ascii_uppercase();
    path == "/api/v2/auth/otp"
        || path == "/api/v2/auth/otp/verification"
        || path.starts_with("/api/v2/auth/two-factor/challenges")
        || (method == "PATCH" && path == "/api/v2/auth/tokens/current")
}

/// 判定写请求是否属于缓存中性操作（不修改业务展示数据，因此无需触发缓存失效）。
fn is_cache_neutral_mutation(method: &str, path: &str) -> bool {
    path == "/api/v2/auth/otp"
        || path == "/api/v2/auth/otp/verification"
        || path.starts_with("/api/v2/auth/two-factor/challenges")
        || (method == "PATCH" && path == "/api/v2/auth/tokens/current")
}

/// 剥离 `/api/v2/` 前缀并将路径按 `/` 拆分为非空路径段列表。
fn path_segments(path: &str) -> Vec<String> {
    path.trim_start_matches("/api/v2/")
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// 检查路径段是否为非空纯 ASCII 数字（用于识别资源主键 ID）。
fn is_numeric_segment(segment: &str) -> bool {
    segment.chars().all(|ch| ch.is_ascii_digit()) && !segment.is_empty()
}

/// 向标签集合写入观看者维度标签（`viewer:{id}` 或 `viewer:anonymous`）。
fn add_viewer_tag(tags: &mut BTreeSet<String>, user_id: Option<i64>) {
    match user_id {
        Some(user_id) => add_tag(tags, format!("viewer:{user_id}")),
        None => add_tag(tags, "viewer:anonymous"),
    }
}

/// 批量标准化并插入静态标签数组。
fn add_tags<const N: usize>(tags: &mut BTreeSet<String>, values: [&str; N]) {
    for value in values {
        add_tag(tags, value);
    }
}

/// 标准化单个标签字符串并插入有序集合。
fn add_tag(tags: &mut BTreeSet<String>, value: impl AsRef<str>) {
    tags.insert(normalize_key_part(value.as_ref()));
}
