// config.go 负责从环境变量解析并校验 Go 后端服务全量配置，供启动入口初始化 HTTP、Oracle 与各功能子模块。
// 核心流程：按 NUXT_ 前缀优先读取共享配置 -> 校验端口、连接池与令牌 TTL 边界 -> 装配存储、聊天、AI、OAuth 与 CORS 策略。
// 关键不变量：RefreshSeconds 必须严格大于 AccessSeconds；PoolMin <= PoolMax；Oracle 连接主机与服务名禁止含连接串特殊字符。
package server

import (
	"errors"
	"strconv"
	"strings"
)

// Config 保存 Go 后端服务运行所需的监听地址、令牌密钥、Oracle 连接池、CORS 及扩展业务配置。
type Config struct {
	Host                                                  string
	Port                                                  int
	AccessKey, RefreshKey                                 string
	OracleHost, OracleService, OracleUser, OraclePassword string
	OraclePort, PoolMin, PoolMax                          int
	Cors                                                  CorsPolicy
	Refresh                                               RefreshConfig
}

// String 与 GoString 对配置整体脱敏，防止日志或错误输出泄露数据库密码及签名密钥。
func (c Config) String() string   { return "ServerConfig [redacted]" }
func (c Config) GoString() string { return c.String() }

// errConfig 表示服务启动配置缺失、格式非法或违反业务约束的统一错误。
var errConfig = errors.New("invalid server configuration")

// sharedNativeEnv 优先读取 NUXT_ 前缀变量以兼容 Nuxt 共享环境，未配置时回退至无前缀变量。
func sharedNativeEnv(lookup func(string) (string, bool), key string) string {
	if value, exists := lookup("NUXT_" + key); exists {
		return value
	}
	value, _ := lookup(key)
	return value
}

// LoadConfig 通过注入的环境变量查找器解析并验证服务配置；任意关键参数非法时拒绝启动。
func LoadConfig(lookup func(string) (string, bool)) (Config, error) {
	get := func(key string) string { value, _ := lookup(key); return value }
	shared := func(key string) string { return sharedNativeEnv(lookup, key) }
	c := Config{Host: get("HOST"), AccessKey: shared("ACCESS_SECRET"), RefreshKey: shared("REFRESH_SECRET"), OracleHost: shared("ORACLE_HOST"), OracleService: shared("ORACLE_SERVICE_NAME"), OracleUser: shared("ORACLE_USER"), OraclePassword: shared("ORACLE_PASSWORD")}
	// 未指定监听主机时默认仅绑定本机回环地址，降低意外暴露风险。
	if c.Host == "" {
		c.Host = "127.0.0.1"
	}
	// 端口优先读取 Go 后端专用变量，缺省再回退通用 PORT。
	port := get("GO_BACKEND_PORT")
	if port == "" {
		port = get("PORT")
	}
	var err error
	// 加载 B23 schema 组合目录及知识文档特性开关。
	c.Refresh.b23Schema, err = loadB23SchemaChoice(get("NEKO_B23_SCHEMA_COMBINATION"), get("NEKO_B23_SCHEMA_CATALOG_FILE"))
	if err != nil {
		return Config{}, err
	}
	c.Refresh.knowledgeDocsEnabled = get("NEKO_B23_KNOWLEDGE_DOCS") != "0"
	// 校验服务端口、Oracle 端口及连接池上下限关系。
	if c.Port, err = configInt(port, 30006, 1, 65535); err != nil {
		return Config{}, err
	}
	if c.OraclePort, err = configInt(shared("ORACLE_PORT"), 1521, 1, 65535); err != nil {
		return Config{}, err
	}
	if c.PoolMin, err = configInt(shared("ORACLE_POOL_MIN"), 2, 0, 10000); err != nil {
		return Config{}, err
	}
	if c.PoolMax, err = configInt(shared("ORACLE_POOL_MAX"), 10, 1, 10000); err != nil || c.PoolMin > c.PoolMax {
		return Config{}, errConfig
	}
	// sessionTTL 区分“变量未设置（走默认值）”与“显式设置为空白（视为非法配置）”，并将秒数限制在 32 位正整数内。
	sessionTTL := func(key string, fallback int) (int, error) {
		value, exists := lookup("NUXT_" + key)
		if !exists {
			value, exists = lookup(key)
		}
		if !exists {
			return fallback, nil
		}
		value = strings.Trim(value, " \t\r\n\f\v")
		if value == "" {
			return 0, errConfig
		}
		return configInt(value, fallback, 1, 2147483647)
	}
	if c.Refresh.AccessSeconds, err = sessionTTL("ACCESS_EXPIRES_IN", 900); err != nil {
		return Config{}, errConfig
	}
	if c.Refresh.RefreshSeconds, err = sessionTTL("REFRESH_EXPIRES_IN", 2592000); err != nil {
		return Config{}, errConfig
	}
	// The Oracle session constraint requires refresh expiry after access expiry.
	// Bound seconds also keep the later seconds-to-Duration conversion safe.
	// 数据库会话约束要求刷新令牌过期时间必须晚于访问令牌，同时有界秒数避免后续转 time.Duration 溢出。
	if c.Refresh.RefreshSeconds <= c.Refresh.AccessSeconds {
		return Config{}, errConfig
	}
	// 依次装配 Cookie 安全标记、搜索预览密钥、存储策略、聊天/审核/未读缓存、AI/认证及可观测性等子配置。
	c.Refresh.CookieSecure = shared("COOKIE_SECURE") == "true"
	if c.Refresh.searchPreview, err = searchPreviewKey(get); err != nil {
		return Config{}, err
	}
	c.Refresh.Storage = storageURLConfig(lookup)
	c.Refresh.bookmarkCatalog = loadBookmarkCatalog(get("NEKOTRIBE_BOOKMARK_CATALOG"))
	c.Refresh.bookmarkCollections = get("NEKOTRIBE_BOOKMARK_COLLECTIONS") != "0"
	c.Refresh.postRevisions = loadPostRevisions(lookup)
	c.Refresh.LocalStorage = localStorageConfig(lookup)
	c.Refresh.callHistory = loadCallHistory(lookup)
	c.Refresh.chatGlobalSearch = loadChatGlobalSearchConfig(lookup)
	c.Refresh.channelDigestEnabled = get("NEKO_B23_CHANNEL_DIGEST") != "0"
	c.Refresh.channelDigestApprovalFile = get("NEKO_B23_CHANNEL_DIGEST_APPROVAL_FILE")
	// 线程化消息特性在全局搜索或频道摘要任一开启时自动联动启用依赖配置。
	c.Refresh.chatThread = loadChatThreadConfig(lookup, c.Refresh.chatGlobalSearch.enabled || c.Refresh.channelDigestEnabled)
	c.Refresh.ModerationAllowAll = get("MODERATION_ALLOW_ALL")
	c.Refresh.ModerationAdminAccounts = get("MODERATION_ADMIN_ACCOUNTS")
	c.Refresh.unreadSummary = get("NEKO_GO_UNREAD_SUMMARY") != "0"
	if c.Refresh.unreadSummary {
		c.Refresh.unreadPolicy = unreadPolicyFile(get("NEKO_UNREAD_MODERATION_ACCOUNTS_FILE"), c.Refresh.ModerationAdminAccounts)
		c.Refresh.unreadCacheEnabled = get("NEKO_GO_UNREAD_COHERENT_CACHE") != "0"
	}
	c.Refresh.AIModelConfig = get("AI_MODEL_CONFIG_JSON")
	c.Refresh.aiTranslation = configuredAITranslation(get)
	c.Refresh.postSummaryEnabled = get("NEKO_B23_POST_SUMMARY") != "0"
	c.Refresh.postSummaryApprovalFile = get("NEKO_B23_POST_SUMMARY_APPROVAL_FILE")
	c.Refresh.sentiment = configuredSentiment(get)
	c.Refresh.userProvider = configuredUserProvider(get)
	c.Refresh.webRTCIce = configuredWebRTCIce(get)
	c.Refresh.passkeys = configuredPasskeys(get("WEBAUTHN_RP_ID"), get("WEBAUTHN_ORIGINS"))
	c.Refresh.githubOAuth = configuredGitHubOAuth(get("GITHUB_OAUTH_CLIENT_ID"), get("GITHUB_OAUTH_CLIENT_SECRET"), get("GITHUB_OAUTH_REDIRECT_URI"))
	c.Refresh.metricsToken = get(observabilityPolicy.TokenEnvironmentVariable)
	if path := get("AI_MODEL_CONFIG_FILE"); path != "" {
		c.Refresh.aiModelFile = &aiModelFile{path: path}
	}
	// 为 AI 模型按需读取环境变量凭据提供受控闭包，避免把全量环境暴露给下游。
	c.Refresh.aiCredential = func(name string) (string, error) {
		value, ok := lookup(name)
		if !ok {
			return "", errConfig
		}
		return value, nil
	}
	c.Refresh.loginRegions = parseLoginRegions(get("NEKO_LOGIN_REGION_MAP"))
	c.Refresh.otpMailer = smtpFromLookup(lookup)
	// 解析反向代理信任开关，决定是否采信代理转发的客户端真实 IP。
	switch strings.ToLower(strings.TrimSpace(get("TRUST_PROXY"))) {
	case "1", "true", "yes", "on":
		c.Refresh.TrustProxy = true
	}
	// 校验核心网络、签名密钥与 Oracle 账号必填项均非空白。
	for _, value := range []string{c.Host, c.AccessKey, c.RefreshKey, c.OracleHost, c.OracleService, c.OracleUser, c.OraclePassword} {
		if strings.TrimSpace(value) == "" {
			return Config{}, errConfig
		}
	}
	// 拒绝 Oracle 主机名和服务名中包含 TNS/EZConnect 语法分隔符及空白字符，防止连接描述符注入。
	if strings.ContainsAny(c.OracleHost, "()/= \t\r\n") || strings.ContainsAny(c.OracleService, "()/= \t\r\n") {
		return Config{}, errConfig
	}
	// 合并两组 CORS 白名单环境变量并标准化去重。
	for _, key := range []string{"CORS_ALLOWED_ORIGINS", "NUXT_CORS_ALLOWED_ORIGINS"} {
		for _, value := range strings.Split(get(key), ",") {
			if origin := normalizeOrigin(strings.TrimSpace(value)); origin != "" && !contains(c.Cors.Origins, origin) {
				c.Cors.Origins = append(c.Cors.Origins, origin)
			}
		}
	}
	// 是否放行 localhost 来源：显式配置优先，未配置时仅在 development 环境下默认允许。
	local, configured := lookup("NUXT_CORS_ALLOW_LOCALHOST_ORIGINS")
	if !configured {
		local, configured = lookup("CORS_ALLOW_LOCALHOST_ORIGINS")
	}
	c.Cors.Localhost = local == "true" || (!configured && get("NODE_ENV") == "development")
	return c, nil
}

// configInt 将原始整数配置解析并校验在闭区间 [min, max] 内；空串返回默认值。
func configInt(raw string, fallback, min, max int) (int, error) {
	if raw == "" {
		return fallback, nil
	}
	n, e := strconv.Atoi(raw)
	if e != nil || n < min || n > max {
		return 0, errConfig
	}
	return n, nil
}
