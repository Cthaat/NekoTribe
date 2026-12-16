// ai_user_provider.go 负责用户个人 AI 服务商（BYOK）的契约加载、入参校验、
// AES-256-GCM 密文封包/解包以及脱敏响应模型构建。
// 供 ai_user_provider_http.go（配置接口与测试）、ai_user_provider_store.go（持久化）
// 及 ai_user_provider_writing.go（写作模型覆盖）共同调用。
// 关键不变量：用户 API Key 使用绑定 owner/preset/baseURL 的 AAD 加密存储，
// 明文缓冲退出即清零，且所有结构体通过 json:"-" 与脱敏 String/GoString 防止凭据泄漏。
package server

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// userProviderDefinition 映射嵌入的个人 AI 服务商契约，约束密码学参数、长度上限、测试超时及 SQL。
type userProviderDefinition struct {
	DefaultBaseURL       string            `json:"default_base_url"`
	ProfileID            string            `json:"profile_id"`
	AADVersion           string            `json:"aad_version"`
	MaxKeyBytes          int               `json:"max_key_bytes"`
	MaxModelLength       int               `json:"max_model_length"`
	MaxBaseURLLength     int               `json:"max_base_url_length"`
	KeyBytes             int               `json:"key_bytes"`
	NonceBytes           int               `json:"nonce_bytes"`
	TagBytes             int               `json:"tag_bytes"`
	TestTimeoutMS        int               `json:"test_timeout_ms"`
	TestMaxResponseBytes int64             `json:"test_max_response_bytes"`
	ContextWindowTokens  int64             `json:"context_window_tokens"`
	MaxOutputTokens      int64             `json:"max_output_tokens"`
	SQL                  map[string]string `json:"sql"`
}

// userProviderContract 在启动期反序列化并强校验契约常量（如 AES-256-GCM 32/12/16 字节参数），
// 任意非法参数即 panic 阻断不安全启动。
var userProviderContract = func() userProviderDefinition {
	var definition userProviderDefinition
	if json.Unmarshal(contracts.AIUserProvider, &definition) != nil || definition.DefaultBaseURL == "" ||
		definition.ProfileID == "" || definition.AADVersion == "" || definition.KeyBytes != 32 ||
		definition.NonceBytes != 12 || definition.TagBytes != 16 || definition.MaxKeyBytes < 1 ||
		definition.MaxModelLength < 1 || definition.MaxBaseURLLength < 1 || definition.TestTimeoutMS < 1 ||
		definition.TestMaxResponseBytes < 1 || definition.ContextWindowTokens <= definition.MaxOutputTokens {
		panic("invalid AI user provider contract")
	}
	return definition
}()

// 个人 AI 服务商领域哨兵错误与合法模型标识符正则。
var (
	errUserProviderInvalid     = errors.New("invalid personal AI provider input")
	errUserProviderReconnect   = errors.New("personal AI provider needs reconnecting")
	errUserProviderUnavailable = errors.New("personal AI provider unavailable")
	errUserProviderMissing     = errors.New("personal AI provider missing")
	userProviderModelPattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`)
)

// maxUserProviderRevision 限制个人配置修订号不超过 JS 安全整数范围约定上限。
const maxUserProviderRevision int64 = 999999999999999

// userProviderSettings 保存服务端运行时配置：管理员提供的可选上游地址及 AES-GCM 主密钥实例。
type userProviderSettings struct {
	provided string
	key      cipher.AEAD
}

// configuredUserProvider 从环境变量加载可选的 provided 基地址与严格 Base64 编码的 32 字节主密钥；
// 主密钥缺失或格式不合规时保留 key=nil，使功能自动处于未配置（setup_available=false）状态。
func configuredUserProvider(get func(string) string) userProviderSettings {
	settings := userProviderSettings{provided: normalizedUserProviderURL(get("AI_USER_PROVIDER_URL"))}
	encoded := strings.TrimSpace(get("AI_USER_PROVIDER_SECRET_B64"))
	key, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(key) != userProviderContract.KeyBytes || base64.StdEncoding.EncodeToString(key) != encoded {
		return settings
	}
	// 构造完加密器后立即擦除栈/堆上的原始对称密钥字节。
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err == nil {
		settings.key, _ = cipher.NewGCM(block)
	}
	return settings
}

// normalizedUserProviderURL 校验基地址须为纯 ASCII 合法 HTTP(S) URL，去除末尾斜杠并限制长度。
func normalizedUserProviderURL(raw string) string {
	value := strings.TrimSpace(raw)
	if !ai.ValidHTTPBaseURL(value) || strings.ContainsFunc(value, func(ch rune) bool { return ch > 0x7e }) {
		return ""
	}
	value = strings.TrimRight(value, "/")
	if len(value) > userProviderContract.MaxBaseURLLength {
		return ""
	}
	return value
}

// url 根据预设标识（default 或 provided）解析目标上游基地址。
func (s userProviderSettings) url(preset string) string {
	switch preset {
	case "default":
		return userProviderContract.DefaultBaseURL
	case "provided":
		return s.provided
	default:
		return ""
	}
}

// validUserProviderModel 校验模型名长度与字符白名单。
func validUserProviderModel(model string) bool {
	return len(model) <= userProviderContract.MaxModelLength && userProviderModelPattern.MatchString(model)
}

// validUserProviderKey 校验 API Key 非空、未超字节上限且仅含可打印非空白 ASCII 字符（0x21..0x7e）。
func validUserProviderKey(key string) bool {
	return key != "" && len(key) <= userProviderContract.MaxKeyBytes && !strings.ContainsFunc(key, func(ch rune) bool { return ch < 0x21 || ch > 0x7e })
}

// userProviderInput 表示用户提交的个人服务商配置参数，APIKey 不参与 JSON 序列化与日志打印。
type userProviderInput struct {
	Preset  string
	Model   string
	Enabled bool
	APIKey  *string `json:"-"`
}

func (userProviderInput) String() string   { return "userProviderInput [redacted]" }
func (userProviderInput) GoString() string { return "userProviderInput [redacted]" }

// parseUserProviderInput 严格解析个人 AI 服务商更新请求，必填 preset/model/enabled 且可选 api_key，
// 拒绝未知字段或重复键以防止请求走私。
func parseUserProviderInput(data []byte) (userProviderInput, error) {
	decoded, valid := ai.DecodeScalarJSON(data, 4)
	body, isObject := decoded.(map[string]any)
	if !valid || !isObject || hasTooManyJSONMembers(data, len(body)) {
		return userProviderInput{}, errUserProviderInvalid
	}
	preset, _ := body["preset"].(string)
	model, _ := body["model"].(string)
	enabled, boolean := body["enabled"].(bool)
	if (preset != "default" && preset != "provided") || !validUserProviderModel(model) || !boolean {
		return userProviderInput{}, errUserProviderInvalid
	}
	input := userProviderInput{Preset: preset, Model: model, Enabled: enabled}
	fields := 3
	if raw, present := body["api_key"]; present {
		key, ok := raw.(string)
		if !ok || !validUserProviderKey(key) {
			return userProviderInput{}, errUserProviderInvalid
		}
		fields++
		input.APIKey = &key
	}
	if len(body) != fields {
		return userProviderInput{}, errUserProviderInvalid
	}
	return input, nil
}

// userProviderRecord 表示持久化的个人 AI 服务商配置记录，SecretBox 存 Base64URL 编码的 nonce+ciphertext+tag。
type userProviderRecord struct {
	Preset    string
	BaseURL   string
	Model     string
	SecretBox string `json:"-"`
	Enabled   bool
	Revision  int64
}

func (userProviderRecord) String() string   { return "userProviderRecord [redacted]" }
func (userProviderRecord) GoString() string { return "userProviderRecord [redacted]" }

// userProviderAAD 构造 AES-GCM 关联认证数据，将密文与版本号、用户 ID、预设和基地址强绑定。
func userProviderAAD(owner int64, preset, baseURL string) []byte {
	return []byte(userProviderContract.AADVersion + "\n" + strconv.FormatInt(owner, 10) + "\n" + preset + "\n" + baseURL)
}

// open 解密并验证用户记录中的 API Key；若服务端预设地址已变更、密文编码不规范或 AAD/GCM 认证失败，
// 则返回 errUserProviderReconnect 提示用户重新填写密钥。
func (s userProviderSettings) open(owner int64, record *userProviderRecord) (string, error) {
	if s.key == nil {
		return "", errUserProviderUnavailable
	}
	if current := s.url(record.Preset); current == "" || record.BaseURL != current {
		return "", errUserProviderReconnect
	}
	prefixSize, tagSize := userProviderContract.NonceBytes, userProviderContract.TagBytes
	maxBoxSize := prefixSize + userProviderContract.MaxKeyBytes + tagSize
	if len(record.SecretBox) > base64.RawURLEncoding.EncodedLen(maxBoxSize) {
		return "", errUserProviderReconnect
	}
	box, err := base64.RawURLEncoding.Strict().DecodeString(record.SecretBox)
	if err != nil || len(box) <= prefixSize+tagSize || len(box) > maxBoxSize || base64.RawURLEncoding.EncodeToString(box) != record.SecretBox {
		return "", errUserProviderReconnect
	}
	data, err := s.key.Open(nil, box[:prefixSize], box[prefixSize:], userProviderAAD(owner, record.Preset, record.BaseURL))
	defer clear(data)
	if err != nil || !validUserProviderKey(string(data)) {
		return "", errUserProviderReconnect
	}
	return string(data), nil
}

// update 根据用户输入与历史记录生成待落库的新修订记录：
// 未提供新 api_key 时仅允许在预设与基地址未变且旧密文仍可正常解开的前提下复用旧 SecretBox；
// 提供新 api_key 时使用随机 Nonce 与绑定后的 AAD 重新加密封包。
func (s userProviderSettings) update(owner int64, input userProviderInput, previous *userProviderRecord) (userProviderRecord, error) {
	if s.key == nil {
		return userProviderRecord{}, errUserProviderUnavailable
	}
	baseURL := s.url(input.Preset)
	if baseURL == "" || !validUserProviderModel(input.Model) {
		return userProviderRecord{}, errUserProviderInvalid
	}
	record := userProviderRecord{Preset: input.Preset, BaseURL: baseURL, Model: input.Model, Enabled: input.Enabled, Revision: 1}
	if previous != nil {
		if previous.Revision < 1 || previous.Revision >= maxUserProviderRevision {
			return userProviderRecord{}, errUserProviderUnavailable
		}
		record.Revision = previous.Revision + 1
	}
	// 省略 api_key 表示仅修改模型或开关状态，但切换预设/地址或原密钥失效时必须强制重填密钥。
	if input.APIKey == nil {
		if previous == nil {
			return userProviderRecord{}, errUserProviderInvalid
		}
		if previous.Preset != input.Preset || previous.BaseURL != baseURL {
			return userProviderRecord{}, errUserProviderReconnect
		}
		if _, err := s.open(owner, previous); err != nil {
			return userProviderRecord{}, err
		}
		record.SecretBox = previous.SecretBox
		return record, nil
	}
	if !validUserProviderKey(*input.APIKey) {
		return userProviderRecord{}, errUserProviderInvalid
	}
	nonce := make([]byte, userProviderContract.NonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return userProviderRecord{}, errUserProviderUnavailable
	}
	// Seal 将密文与认证标签直接追加到 nonce 之后，形成统一的密文信封。
	box := s.key.Seal(nonce, nonce, []byte(*input.APIKey), userProviderAAD(owner, record.Preset, record.BaseURL))
	record.SecretBox = base64.RawURLEncoding.EncodeToString(box)
	return record, nil
}

// userProviderPreset 描述前端可选的上游服务预设项。
type userProviderPreset struct {
	ID      string `json:"id"`
	BaseURL string `json:"base_url"`
}

// userProviderMetadata 是对外返回的用户配置脱敏摘要，不包含任何密钥内容。
type userProviderMetadata struct {
	Preset            string `json:"preset"`
	Model             string `json:"model"`
	Enabled           bool   `json:"enabled"`
	KeyConfigured     bool   `json:"key_configured"`
	Revision          int64  `json:"revision"`
	ReconnectRequired bool   `json:"reconnect_required"`
}

// userProviderResponse 封装个人 AI 服务商配置接口的完整返回载荷。
type userProviderResponse struct {
	SetupAvailable bool                  `json:"setup_available"`
	Presets        []userProviderPreset  `json:"presets"`
	Config         *userProviderMetadata `json:"config"`
}

// response 组装个人 AI 服务商前端响应，并通过尝试解包现有密文探测是否需要重连（如主密钥轮换或预设 URL 变动）。
func (s userProviderSettings) response(owner int64, record *userProviderRecord) userProviderResponse {
	result := userProviderResponse{SetupAvailable: s.key != nil, Presets: []userProviderPreset{{ID: "default", BaseURL: s.url("default")}}}
	if s.provided != "" {
		result.Presets = append(result.Presets, userProviderPreset{ID: "provided", BaseURL: s.provided})
	}
	if record != nil && s.key != nil {
		_, err := s.open(owner, record)
		result.Config = &userProviderMetadata{Preset: record.Preset, Model: record.Model, Enabled: record.Enabled,
			KeyConfigured: true, Revision: record.Revision, ReconnectRequired: err != nil}
	}
	return result
}
