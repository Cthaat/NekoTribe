// 本文件实现 AI 模型路由配置的严格解析、白名单校验、并发安全热更新与按角色查询。
// 上游配置通常来自数据库或环境变量中的审批 JSON，下游供 AI 传输层获取脱敏后的路由快照（Selection）。
// 核心不变量：所有对外返回的 Selection 均为深拷贝；配置错误统一收敛为稳定哨兵错误码，绝不回显原始配置细节或解析诊断信息。
package ai

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

// Selection 表示某业务角色解析后的模型路由快照（内部脱敏副本，不作为公开 API 响应）。
// Selection is an internal, detached routing snapshot, not a public API response.
type Selection struct {
	ConfigurationRevision int64    `json:"configurationRevision"`
	Role                  string   `json:"role"`
	ProfileID             string   `json:"profileId"`
	ProviderID            string   `json:"providerId"`
	Adapter               string   `json:"adapter"`
	BaseURL               string   `json:"baseUrl"`
	Model                 string   `json:"model"`
	ModelVersion          string   `json:"modelVersion,omitempty"`
	APIKeyEnv             *string  `json:"apiKeyEnv"`
	Capabilities          []string `json:"capabilities"`
	ContextWindowTokens   int64    `json:"contextWindowTokens"`
	MaxOutputTokens       int64    `json:"maxOutputTokens"`
}

// 以下哨兵错误码保持稳定且刻意省略配置正文与解析器内部信息，避免泄露敏感配置。
// Stable errors deliberately contain no configuration data or parser diagnostics.
var (
	ErrInvalidConfiguration  = errors.New("INVALID_CONFIGURATION")
	ErrUnknownRole           = errors.New("UNKNOWN_ROLE")
	ErrUnsupportedCapability = errors.New("UNSUPPORTED_CAPABILITY")
	ErrStaleConfiguration    = errors.New("STALE_CONFIGURATION")
	ErrRevisionReused        = errors.New("REVISION_REUSED")
)

// ModelRouter 持有当前生效的模型路由配置，通过读写锁支持高并发只读查询与原子 compare-and-replace 热切换。
type ModelRouter struct {
	mu     sync.RWMutex
	config configuration
}

// configuration 为不可变内部快照，保存版本号、可选绑定代数以及角色到 Selection 的映射。
type configuration struct {
	revision          int64
	bindingGeneration string
	selections        map[string]Selection
}

// provider 对应配置 JSON 中单个上游推理提供方定义。
type provider struct {
	ID        string  `json:"id"`
	Adapter   string  `json:"adapter"`
	BaseURL   string  `json:"baseUrl"`
	APIKeyEnv *string `json:"apiKeyEnv"`
}

// model 对应配置 JSON 中单个模型档案定义，关联某个 provider 并声明能力集与 token 上限。
type model struct {
	ID                  string   `json:"id"`
	ProviderID          string   `json:"providerId"`
	Model               string   `json:"model"`
	ModelVersion        *string  `json:"modelVersion"`
	Capabilities        []string `json:"capabilities"`
	ContextWindowTokens integer  `json:"contextWindowTokens"`
	MaxOutputTokens     integer  `json:"maxOutputTokens"`
}

// integer 仅接受与 JavaScript 安全正整数一致的 JSON 数值格式（1 ~ 2^53-1，允许整数形式的科学计数法但拒绝小数/非数值）。
// integer accepts the integral JSON number forms shared with JavaScript.
type integer int64

// maxStoredModelRevision 约束配置版本号不超过数据库 NUMBER(15) 存储上限。
const maxStoredModelRevision = 999999999999999

// UnmarshalJSON 校验 JSON 原始字节是否为合法正整数且位于 JS 安全整数范围内。
func (n *integer) UnmarshalJSON(data []byte) error {
	if len(data) == 0 || (data[0] != '-' && (data[0] < '0' || data[0] > '9')) {
		return ErrInvalidConfiguration
	}
	f, err := strconv.ParseFloat(string(data), 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f != math.Trunc(f) || f < 1 || f > 9007199254740991 {
		return ErrInvalidConfiguration
	}
	*n = integer(f)
	return nil
}

// 各类配置字段格式约束正则及默认四角色列表。
var identifier = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
var modelVersionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$`)

// ValidModelVersion 校验可选模型版本标识是否符合安全字符集和长度限制（1~128）。
func ValidModelVersion(value string) bool { return modelVersionPattern.MatchString(value) }

var envReference = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
var hostLabel = regexp.MustCompile(`^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$`)
var numericHostLabel = regexp.MustCompile(`^(?:[0-9]+|0[xX][0-9A-Fa-f]+)$`)
var roleNames = []string{"knowledge", "writing", "agent", "moderation"}

// NewModelRouter 解析并校验完整的四角色模型配置 JSON，构造初始路由实例。
func NewModelRouter(configJSON []byte) (*ModelRouter, error) {
	c, err := parseConfiguration(configJSON)
	if err != nil {
		return nil, err
	}
	return &ModelRouter{config: c}, nil
}

// Select 按角色和必需能力集查询模型路由，返回独立副本且不执行任何 I/O 或推理。
// Select returns an independent snapshot; it performs no inference or I/O.
func (r *ModelRouter) Select(role string, requiredCapabilities []string) (Selection, error) {
	if !isRole(role) {
		return Selection{}, ErrUnknownRole
	}
	if !validCapabilities(requiredCapabilities) {
		return Selection{}, ErrUnsupportedCapability
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	s, ok := r.config.selections[role]
	if !ok {
		return Selection{}, ErrInvalidConfiguration
	}
	for _, capability := range requiredCapabilities {
		if !contains(s.Capabilities, capability) {
			return Selection{}, ErrUnsupportedCapability
		}
	}
	return cloneSelection(s), nil
}

// Replace 在写锁保护下执行乐观锁版本号比对（expectedRevision）并要求新版本号严格递增，避免并发热更新覆盖或回退。
// Replace validates and publishes the complete configuration while holding the
// write lock, so concurrent compare-and-replace calls cannot partially apply.
func (r *ModelRouter) Replace(nextJSON []byte, expectedRevision int64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if expectedRevision != r.config.revision {
		return ErrStaleConfiguration
	}
	next, err := parseConfiguration(nextJSON)
	if err != nil {
		return err
	}
	if next.revision <= r.config.revision {
		return ErrRevisionReused
	}
	r.config = next
	return nil
}

// cloneSelection 深拷贝 Capabilities 切片与 APIKeyEnv 指针，防止调用方修改污染路由器内部状态。
func cloneSelection(s Selection) Selection {
	s.Capabilities = append([]string{}, s.Capabilities...)
	if s.APIKeyEnv != nil {
		value := *s.APIKeyEnv
		s.APIKeyEnv = &value
	}
	return s
}

// object 严格解析单个 JSON 对象：按大小写敏感校验白名单键、禁止重复键与尾随字节，并要求所有 required 键存在且非 null。
// object enforces exact, case-sensitive fields and required non-null values.
func object(data json.RawMessage, required []string, optional ...string) (map[string]json.RawMessage, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	if first, err := decoder.Token(); err != nil || first != json.Delim('{') {
		return nil, ErrInvalidConfiguration
	}
	fields := make(map[string]json.RawMessage)
	for decoder.More() {
		token, err := decoder.Token()
		key, ok := token.(string)
		if err != nil || !ok || (!contains(required, key) && !contains(optional, key)) {
			return nil, ErrInvalidConfiguration
		}
		if _, exists := fields[key]; exists {
			return nil, ErrInvalidConfiguration
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, ErrInvalidConfiguration
		}
		fields[key] = value
	}
	if last, err := decoder.Token(); err != nil || last != json.Delim('}') {
		return nil, ErrInvalidConfiguration
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, ErrInvalidConfiguration
	}
	for _, key := range required {
		value, ok := fields[key]
		if !ok || string(value) == "null" {
			return nil, ErrInvalidConfiguration
		}
	}
	return fields, nil
}

// parseConfiguration 使用标准四角色集合解析常规 AI 模型路由配置。
func parseConfiguration(data []byte) (configuration, error) {
	return parseModelConfiguration(data, roleNames, false)
}

// ParseTranslationBinding 解析仅绑定 translation 角色的部署审批配置，同时提取可选的 bindingGeneration 代数标识。
// ParseTranslationBinding reads a deployment-approved, translation-only model configuration.
func ParseTranslationBinding(data []byte) (Selection, string, error) {
	config, err := parseModelConfiguration(data, []string{"translation"}, true)
	if err != nil {
		return Selection{}, "", err
	}
	return config.selections["translation"], config.bindingGeneration, nil
}

// ParseReadingSummaryModel 从审批服务配置中读取阅读摘要专用模型绑定（仅限 post_summary 或 channel_digest）。
// ParseReadingSummaryModel reads the purpose-specific binding from an approved service entry.
func ParseReadingSummaryModel(data []byte, purpose string) (Selection, error) {
	if purpose != "post_summary" && purpose != "channel_digest" {
		return Selection{}, ErrUnknownRole
	}
	config, err := parseModelConfiguration(data, []string{purpose}, false)
	return config.selections[purpose], err
}

// parseModelConfiguration 执行完整配置校验流水线：大小/编码检查 -> 顶层版本检查 -> 提供方校验 -> 模型校验 -> 角色绑定与能力强约束。
func parseModelConfiguration(data []byte, roles []string, translation bool) (configuration, error) {
	invalid := func() (configuration, error) { return configuration{}, ErrInvalidConfiguration }
	// 限制配置体不超过 64KB，且必须是合法 UTF-8 与无孤立代理对转义的 JSON。
	if len(data) > 65536 || !utf8.Valid(data) || !scalarJSONEscapes(data) {
		return invalid()
	}
	var optional []string
	if translation {
		optional = []string{"bindingGeneration"}
	}
	fields, err := object(data, []string{"schemaVersion", "revision", "providers", "models", "bindings"}, optional...)
	if err != nil {
		return invalid()
	}
	var schemaVersion, revision integer
	if json.Unmarshal(fields["schemaVersion"], &schemaVersion) != nil || schemaVersion != 1 ||
		json.Unmarshal(fields["revision"], &revision) != nil || revision > maxStoredModelRevision {
		return invalid()
	}
	var rawProviders, rawModels []json.RawMessage
	if json.Unmarshal(fields["providers"], &rawProviders) != nil || len(rawProviders) == 0 || json.Unmarshal(fields["models"], &rawModels) != nil || len(rawModels) == 0 {
		return invalid()
	}
	// 校验每个上游提供方：限定适配器枚举、URL 合法性、ID 唯一性，并将空字符串 apiKeyEnv 归一化为 nil。
	providers := make(map[string]provider, len(rawProviders))
	for _, raw := range rawProviders {
		if _, err := object(raw, []string{"id", "adapter", "baseUrl"}, "apiKeyEnv"); err != nil {
			return invalid()
		}
		var p provider
		if json.Unmarshal(raw, &p) != nil || !identifier.MatchString(p.ID) || (p.Adapter != "ollama" && p.Adapter != "openai-compatible") || !ValidHTTPBaseURL(p.BaseURL) {
			return invalid()
		}
		if _, exists := providers[p.ID]; exists {
			return invalid()
		}
		if p.APIKeyEnv != nil {
			if *p.APIKeyEnv == "" {
				p.APIKeyEnv = nil
			} else if !envReference.MatchString(*p.APIKeyEnv) {
				return invalid()
			}
		}
		p.BaseURL = strings.TrimRight(p.BaseURL, "/")
		providers[p.ID] = p
	}
	// 校验每个模型档案：关联提供方必须存在、最大输出 token 必须严格小于上下文窗口，并对能力列表排序归一化。
	models := make(map[string]model, len(rawModels))
	for _, raw := range rawModels {
		if _, err := object(raw, []string{"id", "providerId", "model", "capabilities", "contextWindowTokens", "maxOutputTokens"}, "modelVersion"); err != nil {
			return invalid()
		}
		var m model
		if json.Unmarshal(raw, &m) != nil || !identifier.MatchString(m.ID) || !identifier.MatchString(m.ProviderID) || m.Model == "" || strings.TrimFunc(m.Model, configurationWhitespace) != m.Model || !utf8.ValidString(m.Model) || utf8.RuneCountInString(m.Model) > 256 || !validCapabilities(m.Capabilities) || m.ContextWindowTokens > 2147483647 || m.MaxOutputTokens > 2147483647 || m.MaxOutputTokens >= m.ContextWindowTokens {
			return invalid()
		}
		if m.ModelVersion != nil && !ValidModelVersion(*m.ModelVersion) {
			return invalid()
		}
		if _, exists := models[m.ID]; exists {
			return invalid()
		}
		if _, exists := providers[m.ProviderID]; !exists {
			return invalid()
		}
		sort.Strings(m.Capabilities)
		models[m.ID] = m
	}
	bindings, err := object(fields["bindings"], roles)
	if err != nil {
		return invalid()
	}
	c := configuration{revision: int64(revision), selections: make(map[string]Selection, len(roles))}
	if generation, ok := fields["bindingGeneration"]; ok {
		var value string
		if json.Unmarshal(generation, &value) == nil && identifier.MatchString(value) {
			c.bindingGeneration = value
		}
	}
	// 校验角色绑定并强制业务能力不变量：agent 必须具备 tools 能力，moderation 必须具备 structured-output 能力。
	for _, role := range roles {
		var profileID string
		if json.Unmarshal(bindings[role], &profileID) != nil {
			return invalid()
		}
		m, exists := models[profileID]
		if !exists || (role == "agent" && !contains(m.Capabilities, "tools")) || (role == "moderation" && !contains(m.Capabilities, "structured-output")) {
			return invalid()
		}
		p := providers[m.ProviderID]
		version := ""
		if m.ModelVersion != nil {
			version = *m.ModelVersion
		}
		c.selections[role] = cloneSelection(Selection{ConfigurationRevision: int64(revision), Role: role, ProfileID: m.ID, ProviderID: p.ID, Adapter: p.Adapter, BaseURL: p.BaseURL, Model: m.Model, ModelVersion: version, APIKeyEnv: p.APIKeyEnv, Capabilities: m.Capabilities, ContextWindowTokens: int64(m.ContextWindowTokens), MaxOutputTokens: int64(m.MaxOutputTokens)})
	}
	return c, nil
}

// ValidHTTPBaseURL 在发起网络传输前严格校验 AI 服务基地址，拒绝凭据内嵌、查询串/片段、控制字符与歧义主机名。
// ValidHTTPBaseURL validates a configured AI service address before transport.
func ValidHTTPBaseURL(value string) bool {
	if (!strings.HasPrefix(value, "http://") && !strings.HasPrefix(value, "https://")) || strings.ContainsAny(value, "?#\\") || strings.ContainsFunc(value, func(r rune) bool { return configurationWhitespace(r) || r < 32 || r == 127 }) {
		return false
	}
	u, err := url.Parse(value)
	if err != nil || u.User != nil || u.Host == "" || u.Hostname() == "" || u.Opaque != "" {
		return false
	}
	host := u.Hostname()
	if strings.HasPrefix(u.Host, "[") {
		// 方括号主机必须为合法 IPv6 字面量。
		if !strings.Contains(host, ":") || net.ParseIP(host) == nil {
			return false
		}
	} else {
		// 非 IPv6 主机按 DNS 标签逐段检查；若末段为纯数字/十六进制，则必须为规范点分十进制 IPv4，防止八进制/整数 IP 绕过。
		if strings.ContainsAny(host, ":[]") || len(host) > 253 {
			return false
		}
		labels := strings.Split(strings.TrimSuffix(host, "."), ".")
		for _, label := range labels {
			if !hostLabel.MatchString(label) {
				return false
			}
		}
		if numericHostLabel.MatchString(labels[len(labels)-1]) {
			address := net.ParseIP(host)
			if address == nil || address.To4() == nil || address.String() != host {
				return false
			}
		}
	}
	if strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return false
		}
	}
	return true
}

// configurationWhitespace 判断字符是否为空白字符或 UTF-8 BOM（U+FEFF）。
func configurationWhitespace(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' }

// validCapabilities 校验模型能力列表仅包含受支持的无重复枚举值（tools、structured-output、vision）。
func validCapabilities(values []string) bool {
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if (value != "tools" && value != "structured-output" && value != "vision") || seen[value] {
			return false
		}
		seen[value] = true
	}
	return true
}

// contains 判断字符串切片中是否存在完全相等的目标值。
func contains(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

// isRole 判断给定角色名是否属于标准四角色枚举。
func isRole(role string) bool { return contains(roleNames, role) }
