// 全局环境配置建模、解析与严格校验模块。
// 同时支持 `BackendMode::Native`（原生全功能后端，强制校验必填凭据、令牌生命周期、连接池及 Redis URL）
// 与 `BackendMode::Compat`（反向代理兼容模式，支持宿主机/Docker 双环境切换）；
// 所有包含密钥或数据库/Redis 密码的配置类型均自定义 `Debug` 脱敏为 `[redacted]`，防止敏感信息泄漏到日志。

use std::{env, error::Error, fmt};

/// 后端顶层运行时配置集合，由 `AppConfig::from_env` 或 `AppConfig::native_from_lookup` 构建。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppConfig {
    pub backend_mode: BackendMode,
    /// 原生模式专属子配置集合；兼容模式下为 `None`。
    pub native: Option<NativeOptions>,
    pub server: ServerConfig,
    pub auth: AuthConfig,
    pub oracle: OracleConfig,
    pub redis: RedisConfig,
    pub legacy_backend: LegacyBackendConfig,
}

/// 后端运行模式：决定路由层挂载原生业务实现还是反向代理旧版上游。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackendMode {
    /// 兼容代理模式，将 `/api/v2/*` 等流量转发至旧版 Nuxt 上游服务。
    Compat,
    /// 原生全功能模式（默认），直接连接 Oracle 与 Redis 提供全部业务接口。
    Native,
}
impl BackendMode {
    /// 解析 `RUST_BACKEND_MODE` 环境变量：未设置或为 `"native"` 默认原生模式，`"compat"` 进入兼容模式，其余值报错。
    pub fn parse(raw: Option<&str>) -> Result<Self, ConfigError> {
        match raw {
            None | Some("native") => Ok(Self::Native),
            Some("compat") => Ok(Self::Compat),
            _ => Err(ConfigError::new("invalid backend mode")),
        }
    }
}
/// Access / Refresh 令牌 HMAC 签名密钥对；自定义 `Debug` 脱敏输出，禁止明文落盘日志。
#[derive(Clone, PartialEq, Eq)]
pub struct SigningKeys {
    access: String,
    refresh: String,
}
impl fmt::Debug for SigningKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SigningKeys [redacted]")
    }
}
impl SigningKeys {
    /// 基于当前访问与刷新密钥字节构造 JWT 编解码器。
    pub fn codec(&self) -> Result<crate::auth::TokenCodec, crate::auth::TokenError> {
        crate::auth::TokenCodec::new(self.access.as_bytes(), self.refresh.as_bytes())
    }
}
/// 原生模式专属的业务子系统配置聚合（搜索游标密钥、CORS、令牌刷新策略、存储、SMTP、AI 与监控抓取鉴权）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeOptions {
    pub(crate) search_cursor: Option<crate::search::protocol::CursorKey>,
    pub keys: SigningKeys,
    pub cors: crate::auth::sessions::CorsPolicy,
    pub refresh_policy: crate::auth::sessions::RefreshPolicy,
    pub storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    pub local_storage: crate::storage::local_http::LocalStorageConfig,
    pub smtp: crate::auth::otp::SmtpConfig,
    pub ai_moderation: crate::ai::conversation_http::ModerationSettings,
    pub ai_writing: crate::ai::writing::Settings,
    pub(crate) metrics_access: crate::observability::ScrapeAccess,
}

/// HTTP 服务绑定监听地址与端口配置。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
}

/// 认证相关基础配置（安全响应头与 Cookie 安全标志共用）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthConfig {
    pub cookie_secure: bool,
}

/// Oracle 数据库连接参数与连接池上下限；自定义 `Debug` 屏蔽账号与密码细节。
#[derive(Clone, PartialEq, Eq)]
pub struct OracleConfig {
    pub host: String,
    pub port: u16,
    pub service_name: String,
    pub user: String,
    pub password: String,
    pub pool_min: usize,
    pub pool_max: usize,
}

impl fmt::Debug for OracleConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("OracleConfig [redacted]")
    }
}
/// Redis 连接配置（支持完整连接 URL 或拆分字段）；自定义 `Debug` 屏蔽密码与认证 URL。
#[derive(Clone, PartialEq, Eq)]
pub struct RedisConfig {
    pub url: Option<String>,
    pub host: String,
    pub port: u16,
    pub db: u16,
    pub password: Option<String>,
}
impl fmt::Debug for RedisConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RedisConfig [redacted]")
    }
}

/// 兼容代理模式下旧版上游后端的基础 URL 配置。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LegacyBackendConfig {
    pub base_url: String,
}

/// 环境配置解析或范围校验失败时返回的结构化错误类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    message: String,
}

impl ConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl Error for ConfigError {}

/// 原生模式跨端共享环境变量查找约定：优先读取 `NUXT_<KEY>`（复用前端/Nuxt 部署清单），未设置时回落到无前缀 `<KEY>`。
pub(crate) fn shared_native_value(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
) -> Option<String> {
    get(&format!("NUXT_{key}")).or_else(|| get(key))
}

impl AppConfig {
    /// 通过外部注入的键值查询闭包构建并严格校验原生模式配置（便于离线配置检查与无副作用单元测试）。
    pub fn native_from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let shared = |key: &str| shared_native_value(&get, key);
        // 必填项要求存在且去除空白后非空，防止空字符串绕过配置检查。
        let required = |key: &str| {
            shared(key)
                .filter(|v| !v.trim().is_empty())
                .ok_or_else(|| ConfigError::new(format!("missing native setting: {key}")))
        };
        let port = |key: &str, default: u16| {
            shared(key)
                .filter(|v| !v.is_empty())
                .map(|v| native_port(&v))
                .unwrap_or(Ok(default))
        };
        let pool = |key: &str, default: usize| {
            shared(key)
                .filter(|v| !v.is_empty())
                .map(|v| {
                    v.parse::<usize>()
                        .map_err(|_| ConfigError::new("invalid pool range"))
                })
                .unwrap_or(Ok(default))
        };
        // 校验 Oracle 连接池上下界：要求 1 <= pool_max <= 10000 且 pool_min <= pool_max。
        let pool_min = pool("ORACLE_POOL_MIN", 2)?;
        let pool_max = pool("ORACLE_POOL_MAX", 10)?;
        if pool_max == 0 || pool_min > pool_max || pool_max > 10000 {
            return Err(ConfigError::new("invalid pool range"));
        }
        // 监听端口优先级：RUST_BACKEND_PORT > PORT > 30003；监听地址缺省回环地址 127.0.0.1。
        let server_port = get("RUST_BACKEND_PORT")
            .or_else(|| get("PORT"))
            .map(|v| native_port(&v))
            .transpose()?
            .unwrap_or(30003);
        let host = get("HOST").unwrap_or_else(|| "127.0.0.1".into());
        if host.trim().is_empty() {
            return Err(ConfigError::new("invalid host"));
        }
        // 解析令牌有效期（秒），允许裁剪常见 ASCII 空白字符并严格要求正整数。
        let ttl = |nuxt_key: &str, legacy_key: &str, default: u64| {
            get(nuxt_key)
                .or_else(|| get(legacy_key))
                .map(|v| {
                    v.trim_matches([' ', '\t', '\r', '\n', '\x0c', '\x0b'])
                        .parse::<u64>()
                        .ok()
                        .filter(|v| *v > 0)
                        .ok_or_else(|| ConfigError::new("invalid token lifetime"))
                })
                .unwrap_or(Ok(default))
        };
        let access_seconds = ttl("NUXT_ACCESS_EXPIRES_IN", "ACCESS_EXPIRES_IN", 900)?;
        let refresh_seconds = ttl("NUXT_REFRESH_EXPIRES_IN", "REFRESH_EXPIRES_IN", 2_592_000)?;
        let now = chrono::Utc::now().timestamp().max(0) as u64;
        let max_timestamp = chrono::DateTime::<chrono::Utc>::MAX_UTC.timestamp() as u64;
        // 刷新令牌有效期必须严格大于访问令牌，且在 i32::MAX 与 UTC 时间戳安全上限内，避免数据库或时间计算溢出。
        if refresh_seconds <= access_seconds
            || refresh_seconds > i32::MAX as u64
            || now
                .checked_add(refresh_seconds)
                .is_none_or(|value| value > max_timestamp)
        {
            return Err(ConfigError::new("invalid token lifetime"));
        }
        Ok(Self {
            backend_mode: BackendMode::Native,
            native: Some(NativeOptions {
                // 全局搜索游标密钥策略：显式禁用则关闭；显式开启时必须提供合法密钥；未配置开关时仅当提供非空密钥才解析。
                search_cursor: match get("GLOBAL_SEARCH_ENABLED").as_deref() {
                    Some("false" | "0") => None,
                    None => match get("SEARCH_CURSOR_KEY_B64URL") {
                        None => None,
                        Some(raw) if raw.is_empty() => None,
                        Some(raw) => Some(
                            crate::search::protocol::CursorKey::parse(&raw)
                                .ok_or_else(|| ConfigError::new("invalid or missing SEARCH_CURSOR_KEY_B64URL"))?,
                        ),
                    },
                    Some("true" | "1") => Some(
                        get("SEARCH_CURSOR_KEY_B64URL")
                            .and_then(|raw| crate::search::protocol::CursorKey::parse(&raw))
                            .ok_or_else(|| ConfigError::new("invalid or missing SEARCH_CURSOR_KEY_B64URL"))?,
                    ),
                    _ => return Err(ConfigError::new("invalid GLOBAL_SEARCH_ENABLED")),
                },
                keys: SigningKeys {
                    access: required("ACCESS_SECRET")?,
                    refresh: required("REFRESH_SECRET")?,
                },
                cors: crate::auth::sessions::CorsPolicy::from_lookup(&get),
                refresh_policy: crate::auth::sessions::RefreshPolicy {
                    access_seconds,
                    refresh_seconds,
                    cookie_secure: shared("COOKIE_SECURE").as_deref() == Some("true"),
                },
                storage_urls: crate::auth::storage_urls::StorageUrlPolicy::from_lookup(&get),
                local_storage: crate::storage::local_http::LocalStorageConfig::from_lookup(&get),
                smtp: crate::auth::otp::SmtpConfig::from_lookup(&get),
                ai_moderation: crate::ai::conversation_http::ModerationSettings::from_lookup(&get),
                ai_writing: crate::ai::writing::Settings::from_lookup(&get),
                metrics_access: crate::observability::ScrapeAccess::from_lookup(&get),
            }),
            server: ServerConfig {
                host,
                port: server_port,
            },
            auth: AuthConfig {
                cookie_secure: parse_bool(shared("COOKIE_SECURE").as_deref()),
            },
            oracle: OracleConfig {
                host: required("ORACLE_HOST")?,
                port: port("ORACLE_PORT", 1521)?,
                service_name: required("ORACLE_SERVICE_NAME")?,
                user: required("ORACLE_USER")?,
                password: required("ORACLE_PASSWORD")?,
                pool_min,
                pool_max,
            },
            redis: native_redis_from_lookup(&get)?,
            legacy_backend: LegacyBackendConfig {
                base_url: String::new(),
            },
        })
    }
    /// 从当前进程环境变量加载应用配置。
    /// `BackendMode::Native` 委托给 `native_from_lookup` 严格校验；`BackendMode::Compat` 按宿主机/Docker 环境自动选择连接默认值。
    pub fn from_env() -> Result<Self, ConfigError> {
        if BackendMode::parse(env::var("RUST_BACKEND_MODE").ok().as_deref())? == BackendMode::Native
        {
            return Self::native_from_lookup(|key| env::var(key).ok());
        }
        // 兼容代理模式默认监听 0.0.0.0:8080，便于容器内或本地网关直接接入。
        let host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
        let port = env_var("RUST_BACKEND_PORT")
            .or_else(|| env_var("PORT"))
            .map(|raw| parse_port(&raw))
            .transpose()?
            .unwrap_or(8080);

        // 根据容器标识环境变量或 /.dockerenv 文件自动决定 DOCKER_* 与本地变量的优先级。
        let docker_mode = docker_mode_enabled();
        let oracle_host = pick_env_value(
            docker_mode,
            env_var("DOCKER_ORACLE_HOST").as_deref(),
            env_var("ORACLE_HOST").as_deref(),
            "localhost",
        );
        let oracle_port = parse_port(&pick_env_value(
            docker_mode,
            env_var("DOCKER_ORACLE_PORT").as_deref(),
            env_var("ORACLE_PORT").as_deref(),
            "1521",
        ))?;
        let oracle_pool_min = env_var("ORACLE_POOL_MIN")
            .and_then(|raw| raw.parse::<usize>().ok())
            .unwrap_or(2);
        // 兼容模式下自动钳制 pool_max >= pool_min，保证连接池区间始终有效。
        let oracle_pool_max = env_var("ORACLE_POOL_MAX")
            .and_then(|raw| raw.parse::<usize>().ok())
            .unwrap_or(10)
            .max(oracle_pool_min);

        let redis_url = pick_env_value_optional(
            docker_mode,
            env_var("DOCKER_REDIS_URL").as_deref(),
            env_var("REDIS_URL").as_deref(),
        );
        let redis_host = pick_env_value(
            docker_mode,
            env_var("DOCKER_REDIS_HOST").as_deref(),
            env_var("REDIS_HOST").as_deref(),
            "127.0.0.1",
        );
        let redis_port = parse_port(&pick_env_value(
            docker_mode,
            env_var("DOCKER_REDIS_PORT").as_deref(),
            env_var("REDIS_PORT").as_deref(),
            "6379",
        ))?;
        let redis_db = env_var("REDIS_DB")
            .and_then(|raw| raw.parse::<u16>().ok())
            .unwrap_or(0);

        Ok(Self {
            backend_mode: BackendMode::Compat,
            native: None,
            server: ServerConfig { host, port },
            auth: AuthConfig {
                cookie_secure: parse_bool(env_var("COOKIE_SECURE").as_deref()),
            },
            oracle: OracleConfig {
                host: oracle_host,
                port: oracle_port,
                service_name: env_var("ORACLE_SERVICE_NAME")
                    .unwrap_or_else(|| "ORCLPDB1".to_string()),
                user: env_var("ORACLE_USER").unwrap_or_else(|| "neko_app".to_string()),
                password: env_var("ORACLE_PASSWORD").unwrap_or_default(),
                pool_min: oracle_pool_min,
                pool_max: oracle_pool_max,
            },
            redis: RedisConfig {
                url: redis_url,
                host: redis_host,
                port: redis_port,
                db: redis_db,
                password: env_var("REDIS_PASSWORD"),
            },
            legacy_backend: LegacyBackendConfig {
                base_url: pick_env_value(
                    docker_mode,
                    env_var("DOCKER_LEGACY_BACKEND_BASE_URL").as_deref(),
                    env_var("LEGACY_BACKEND_BASE_URL").as_deref(),
                    if docker_mode {
                        "http://app:3000"
                    } else {
                        "http://127.0.0.1:30001"
                    },
                ),
            },
        })
    }

    /// 构造无外部环境依赖的兼容模式测试夹具配置，供单元测试与集成测试复用。
    pub fn for_test() -> Self {
        Self {
            backend_mode: BackendMode::Compat,
            native: None,
            server: ServerConfig {
                host: "127.0.0.1".to_string(),
                port: 8080,
            },
            auth: AuthConfig {
                cookie_secure: false,
            },
            oracle: OracleConfig {
                host: "localhost".to_string(),
                port: 5501,
                service_name: "ORCLPDB1".to_string(),
                user: "neko_app".to_string(),
                password: "fixture-oracle-password".to_string(),
                pool_min: 2,
                pool_max: 10,
            },
            redis: RedisConfig {
                url: None,
                host: "127.0.0.1".to_string(),
                port: 6379,
                db: 0,
                password: None,
            },
            legacy_backend: LegacyBackendConfig {
                base_url: "http://127.0.0.1:30001".to_string(),
            },
        }
    }
}

/// 解析并严格归一化原生模式 Redis 配置。
/// 支持 Docker 专属覆写、IPv6 主机包裹、独立 host/port/db/password 覆盖，并将最终结果归整为带完整认证信息的标准 URL。
fn native_redis_from_lookup(
    get: &impl Fn(&str) -> Option<String>,
) -> Result<RedisConfig, ConfigError> {
    let value = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| get(key).filter(|v| !v.is_empty()))
    };
    let docker = [
        "NEKOTRIBE_DOCKER",
        "RUNNING_IN_DOCKER",
        "RUST_BACKEND_DOCKER",
    ]
    .iter()
    .any(|key| parse_bool(get(key).as_deref()));
    let shared = |key| shared_native_value(get, key).filter(|value| !value.is_empty());
    let mut raw = shared("REDIS_URL");
    let mut host = shared("REDIS_HOST");
    let mut port = shared("REDIS_PORT");
    // Docker 环境下允许 DOCKER_REDIS_* 优先覆盖常规 Redis 连接项。
    if docker {
        raw = value(&["DOCKER_REDIS_URL"]).or(raw);
        host = value(&["DOCKER_REDIS_HOST"]).or(host);
        port = value(&["DOCKER_REDIS_PORT"]).or(port);
    }
    let mut raw = raw.unwrap_or_else(|| "redis://127.0.0.1:6379/0".into());
    if !raw.contains("://") {
        raw = format!("redis://{raw}");
    }
    let invalid = || ConfigError::new("invalid Redis configuration");
    let mut url = reqwest::Url::parse(&raw).map_err(|_| invalid())?;
    // 仅允许 redis/rediss 协议，必须存在有效主机名，且禁止 URL 片段与 0 端口。
    if !matches!(url.scheme(), "redis" | "rediss")
        || url.host_str().is_none()
        || url.fragment().is_some()
        || url.port() == Some(0)
    {
        return Err(invalid());
    }
    if let Some(host) = host {
        // 裸 IPv6 地址需用方括号包裹以满足 RFC 3986 URL 主机语法。
        let host = if host.parse::<std::net::Ipv6Addr>().is_ok() {
            format!("[{host}]")
        } else {
            host
        };
        url.set_host(Some(&host)).map_err(|_| invalid())?;
    }
    let port = match port {
        Some(port) => native_port(&port).map_err(|_| invalid())?,
        None => url.port().unwrap_or(6379),
    };
    url.set_port(Some(port)).map_err(|_| invalid())?;
    // 从 URL 路径解析默认 DB 编号，再允许 REDIS_DB 显式覆盖并回写规范化路径。
    let path = url.path().trim_start_matches('/');
    let mut db = if path.is_empty() {
        0
    } else {
        path.parse::<u16>().map_err(|_| invalid())?
    };
    if let Some(value) = shared("REDIS_DB") {
        db = value.parse::<u16>().map_err(|_| invalid())?;
    }
    url.set_path(&format!("/{db}"));
    if let Some(password) = shared("REDIS_PASSWORD") {
        // The URL setter preserves percent escapes, but the Redis client decodes them.
        // This setting is a literal password rather than URL userinfo.
        // 将密码字面量中的 `%` 预转义为 `%25`，避免下游 Redis 客户端按 URL 规则误解码导致密码失真。
        let password = password.replace('%', "%25");
        url.set_password(Some(&password)).map_err(|_| invalid())?;
    }
    Ok(RedisConfig {
        host: url.host_str().ok_or_else(invalid)?.to_owned(),
        port,
        db,
        url: Some(url.to_string()),
        password: None,
    })
}

impl ServerConfig {
    /// 格式化为 `TcpListener` 使用的 `host:port` 监听地址。
    pub fn bind_addr(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }
}

impl OracleConfig {
    /// 格式化为 Oracle Easy Connect 连接串（`host:port/service_name`）。
    pub fn connect_string(&self) -> String {
        format!("{}:{}/{}", self.host, self.port, self.service_name)
    }
}

impl RedisConfig {
    /// 生成供 `redis::Client::open` 使用的完整连接 URL（优先归一化已有 `url`，否则由拆分字段拼装）。
    pub fn connection_url(&self) -> String {
        if let Some(url) = &self.url {
            return normalize_redis_url(url, self.password.as_deref(), self.db);
        }

        match &self.password {
            Some(password) if !password.is_empty() => {
                format!(
                    "redis://:{password}@{}:{}/{}",
                    self.host, self.port, self.db
                )
            }
            _ => format!("redis://{}:{}/{}", self.host, self.port, self.db),
        }
    }
}

/// 补全兼容模式 Redis URL 中可能缺失的协议前缀、密码认证段与 DB 路径后缀。
fn normalize_redis_url(input: &str, password: Option<&str>, db: u16) -> String {
    let mut url = if input.contains("://") {
        input.to_string()
    } else {
        format!("redis://{input}")
    };

    // 若 URL 尚未内嵌 userinfo（不含 `@`），则将外部配置的密码注入 `redis://:<password>@...`。
    if let Some(password) = password.filter(|value| !value.is_empty()) {
        let scheme = "redis://";
        if let Some(rest) = url.strip_prefix(scheme) {
            let authority = rest.split('/').next().unwrap_or_default();
            if !authority.contains('@') {
                url = format!("{scheme}:{password}@{rest}");
            }
        }
    }

    // 路径未指定库号时追加 `/<db>`，保证连接目标库明确。
    if let Some(rest) = url.strip_prefix("redis://") {
        if !rest.contains('/') {
            url.push('/');
            url.push_str(&db.to_string());
        }
    }

    url
}

/// 读取进程环境变量并过滤掉纯空白值。
fn env_var(key: &str) -> Option<String> {
    env::var(key).ok().filter(|value| !value.trim().is_empty())
}

/// 判断当前进程是否运行在 Docker 容器环境中：检查容器标记环境变量或 `/.dockerenv` 文件。
fn docker_mode_enabled() -> bool {
    parse_bool(env_var("RUST_BACKEND_DOCKER").as_deref())
        || parse_bool(env_var("NEKOTRIBE_DOCKER").as_deref())
        || parse_bool(env_var("RUNNING_IN_DOCKER").as_deref())
        || std::path::Path::new("/.dockerenv").exists()
}

/// 按当前运行环境（Docker / 宿主机）优先选取对应配置值，两者均缺失时返回默认值。
fn pick_env_value(
    docker_mode: bool,
    docker_value: Option<&str>,
    local_value: Option<&str>,
    fallback: &str,
) -> String {
    pick_env_value_optional(docker_mode, docker_value, local_value)
        .unwrap_or_else(|| fallback.to_string())
}

/// 在 Docker 与本地候选值之间按环境排序选取首个非空白值（另一方作为回退候选）。
fn pick_env_value_optional(
    docker_mode: bool,
    docker_value: Option<&str>,
    local_value: Option<&str>,
) -> Option<String> {
    let first = if docker_mode {
        docker_value
    } else {
        local_value
    };
    let second = if docker_mode {
        local_value
    } else {
        docker_value
    };

    first
        .filter(|value| !value.trim().is_empty())
        .or_else(|| second.filter(|value| !value.trim().is_empty()))
        .map(ToString::to_string)
}

/// 解析兼容模式端口号（允许 `u16` 全范围，便于测试环境使用端口 0 触发临时端口分配）。
fn parse_port(raw: &str) -> Result<u16, ConfigError> {
    raw.parse::<u16>()
        .map_err(|_| ConfigError::new(format!("invalid port value: {raw}")))
}
/// 解析原生模式端口号：严格拒绝 0 端口，要求有效范围 `1..=65535`。
fn native_port(raw: &str) -> Result<u16, ConfigError> {
    raw.parse::<u16>()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| ConfigError::new("invalid port value"))
}

/// 宽松解析布尔环境变量，忽略前后空白与大小写，仅 `true`/`1`/`yes`/`on` 视为真。
fn parse_bool(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("true" | "1" | "yes" | "on")
    )
}

/// 配置地址格式化与宿主机/Docker 双环境选择逻辑的单元测试。
#[cfg(test)]
mod tests {
    use super::{pick_env_value, ServerConfig};

    #[test]
    fn server_config_formats_bind_address() {
        let config = ServerConfig {
            host: "127.0.0.1".to_string(),
            port: 8080,
        };

        assert_eq!(config.bind_addr(), "127.0.0.1:8080");
    }

    #[test]
    fn host_mode_prefers_local_values_even_when_docker_values_are_loaded_from_env_file() {
        assert_eq!(
            pick_env_value(false, Some("oracle19c"), Some("localhost"), "fallback"),
            "localhost"
        );
        assert_eq!(
            pick_env_value(
                false,
                Some("redis://redis:6379"),
                Some("redis://localhost:6379"),
                ""
            ),
            "redis://localhost:6379"
        );
    }

    #[test]
    fn docker_mode_prefers_docker_values() {
        assert_eq!(
            pick_env_value(true, Some("oracle19c"), Some("localhost"), "fallback"),
            "oracle19c"
        );
    }
}
