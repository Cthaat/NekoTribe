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

const (
	translationCachePrefix  = "neko:ai:translate:v1:"
	translationCacheTTL     = 120 * time.Second
	translationCacheTimeout = 150 * time.Millisecond
	translationCacheMaxJSON = translationOutputLimit*6 + 32
)

type translationCacheConfig struct {
	secret                    []byte
	keyGeneration, deployment string
}

var translationDeploymentID = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
var translationKeyGeneration = regexp.MustCompile("^[1-9][0-9]{0,14}$")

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

func (c translationCacheConfig) key(actor int64, input translationInput, binding translationBinding) string {
	if len(c.secret) == 0 || binding.generation == "" {
		return ""
	}
	sum := hmac.New(sha256.New, c.secret)
	_, _ = sum.Write(c.frame(actor, input, binding))
	return translationCachePrefix + hex.EncodeToString(sum.Sum(nil))
}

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

type translationCacheValue struct {
	Version int    `json:"version"`
	Text    string `json:"text"`
}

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
