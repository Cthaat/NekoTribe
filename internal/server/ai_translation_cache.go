// ai_translation_cache.go 实现 AI 翻译结果的短期 Redis 缓存读写与防碰撞键派生。
// 通过带长度前缀的二进制帧和 HMAC-SHA256 按用户、部署环境、密钥代次与模型版本严格隔离缓存键，
// 并在读取时使用有界 GETRANGE 与完整输出/链接校验防范缓存投毒或超长载荷攻击。
package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strconv"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// 翻译缓存键前缀、生存期（120s）、单次操作超时（150ms）及合法 JSON 包装最大字节数
// （按最坏情况下每个字节转义为 6 字节 \uXXXX 加上包装结构开销估算）。
const (
	translationCachePrefix  = "neko:ai:translate:v1:"
	translationCacheTTL     = 120 * time.Second
	translationCacheTimeout = 150 * time.Millisecond
	translationCacheMaxJSON = translationOutputLimit*6 + 32
)

// translationCacheConfig 持有用于派生 HMAC 缓存键的 32 字节密钥、密钥代次与部署环境标识。
type translationCacheConfig struct {
	secret                    []byte
	keyGeneration, deployment string
}

// 部署环境标识与缓存密钥代次的合法格式正则约束。
var translationDeploymentID = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
var translationKeyGeneration = regexp.MustCompile("^[1-9][0-9]{0,14}$")

// configuredTranslationCache 解析翻译缓存环境变量；任一参数缺失或格式非法时返回零值配置以安全禁用缓存。
func configuredTranslationCache(get func(string) string) translationCacheConfig {
	secretHex := get("NEKO_B23_TRANSLATION_CACHE_KEY_HEX")
	generation := get("NEKO_B23_TRANSLATION_CACHE_KEY_GENERATION")
	deployment := get("NEKO_B23_TRANSLATION_CACHE_DEPLOYMENT")
	if len(secretHex) != 64 || !translationKeyGeneration.MatchString(generation) || !translationDeploymentID.MatchString(deployment) {
		return translationCacheConfig{}
	}
	secret, err := hex.DecodeString(secretHex)
	if err != nil {
		return translationCacheConfig{}
	}
	return translationCacheConfig{secret, generation, deployment}
}

// key 计算当前翻译请求对应的隔离 Redis 缓存键；缓存未启用或模型绑定代次缺失时返回空字符串。
func (c translationCacheConfig) key(actor int64, input translationInput, binding translationBinding) string {
	if len(c.secret) == 0 || binding.generation == "" {
		return ""
	}
	sum := hmac.New(sha256.New, c.secret)
	_, _ = sum.Write(c.frame(actor, input, binding))
	return translationCachePrefix + hex.EncodeToString(sum.Sum(nil))
}

// frame 将所有隔离维度（协议版本、密钥代次、部署名、用户 ID、原文、语言对、配置版本与绑定代次）
// 按 4 字节大端长度前缀顺序拼接为无歧义字节帧，防止字段边界拼接碰撞。
func (c translationCacheConfig) frame(actor int64, input translationInput, binding translationBinding) []byte {
	fields := [...]string{
		"neko-ai-translation-v1", c.keyGeneration, c.deployment, strconv.FormatInt(actor, 10),
		input.text, input.source, input.target, "1",
		strconv.FormatInt(binding.model.ConfigurationRevision, 10), binding.generation,
	}
	var frame []byte
	for _, field := range fields {
		frame = binary.BigEndian.AppendUint32(frame, uint32(len(field)))
		frame = append(frame, field...)
	}
	return frame
}

// translationCacheValue 定义存储在 Redis 中的带版本包装译文结构。
type translationCacheValue struct {
	Version int    `json:"version"`
	Text    string `json:"text"`
}

// readTranslationCache 从 Redis 有界读取并严格验证缓存译文：
// 拒绝超长值、格式非法、多余字段、版本不符以及未通过链接安全校验的缓存内容（任何异常均降级为未命中）。
func (l *RedisAIModelQuota) readTranslationCache(ctx context.Context, key, original string) string {
	ctx, cancel := context.WithTimeout(ctx, translationCacheTimeout)
	defer cancel()
	// GETRANGE reads at most one byte beyond the largest valid envelope.
	raw, err := l.client.GetRange(ctx, key, 0, translationCacheMaxJSON).Result()
	if err != nil || raw == "" || len(raw) > translationCacheMaxJSON {
		return ""
	}
	body := []byte(raw)
	decoded, valid := ai.DecodeScalarJSON(body, 2)
	object, exact := decoded.(map[string]any)
	if !valid || !exact || len(object) != 2 || hasTooManyJSONMembers(body, 2) || object["version"] != float64(1) {
		return ""
	}
	text, ok := object["text"].(string)
	if !ok || !validTranslationOutput(text) || !permitsTranslationLinks(original, text) {
		return ""
	}
	return text
}

// writeTranslationCache 以尽力而为（best-effort）方式通过 SetNX 写入带 120 秒 TTL 的缓存译文，
// 避免覆盖已有条目且忽略写入错误以免阻塞主流程。
func (l *RedisAIModelQuota) writeTranslationCache(ctx context.Context, key, text string) {
	if ctx.Err() != nil {
		return
	}
	raw, err := json.Marshal(translationCacheValue{1, text})
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, translationCacheTimeout)
	defer cancel()
	_ = l.client.SetNX(ctx, key, raw, translationCacheTTL).Err()
}
