// ai_sentiment.go 封装外部情感分析服务（SentimentFlow）的契约解析、安全 HTTP 客户端、
// 批量并发预测以及基于 epoch 的滑动失败计数熔断器，为审核与群组草稿工具提供降级安全的情感信号。
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// sentimentDefinition 映射内嵌的情感分析契约配置，包含工具定义、标签别名、超时与熔断阈值。
type sentimentDefinition struct {
	Tool            groupDraftTool      `json:"tool"`
	Labels          map[string][]string `json:"labels"`
	OldScores       []string            `json:"old_scores"`
	TimeoutMS       int                 `json:"timeout_ms"`
	FailureLimit    int                 `json:"failure_limit"`
	CooldownMS      int                 `json:"cooldown_ms"`
	MaxReplyBytes   int64               `json:"max_reply_bytes"`
	SamplePerWindow int                 `json:"sample_per_window"`
	MaxSamples      int                 `json:"max_samples"`
	QueuePostQuery  string              `json:"queue_post_query"`
}

// sentimentContract 在包初始化时解码并校验内嵌的情感服务契约，契约损坏时立即 panic 阻断启动。
var sentimentContract = func() sentimentDefinition {
	var definition sentimentDefinition
	if json.Unmarshal(contracts.AISentiment, &definition) != nil || definition.Tool.Name == "" || definition.QueuePostQuery == "" ||
		len(definition.OldScores) != 6 || definition.MaxSamples != 8 || definition.SamplePerWindow != 4 ||
		definition.TimeoutMS <= 0 || definition.FailureLimit <= 0 || definition.CooldownMS <= 0 || definition.MaxReplyBytes <= 0 {
		panic("invalid AI sentiment contract")
	}
	return definition
}()

// sentimentLabels 将上游可能返回的各类原始标签别名反向映射为统一规范标签。
var sentimentLabels = func() map[string]string {
	labels := map[string]string{}
	for normalized, values := range sentimentContract.Labels {
		for _, label := range values {
			labels[label] = normalized
		}
	}
	return labels
}()

// errSentimentUnavailable 表示外部情感分析服务请求失败、响应非法或处于熔断不可用状态。
var errSentimentUnavailable = errors.New("sentiment signal unavailable")

// sentimentSignal 表示规范化后的单条文本情感标签及置信度（范围 0..1）。
type sentimentSignal struct {
	Label      string  `json:"label"`
	Confidence float64 `json:"confidence"`
}

// sentimentClient 持有情感分析服务的端点、凭据、HTTP 客户端及受互斥锁保护的熔断器状态。
type sentimentClient struct {
	endpoint, token string
	http            *http.Client
	mutex           sync.Mutex
	failedBatches   int
	openUntil       time.Time
	epoch           uint64
}

// configuredSentiment 从配置读取函数构造情感分析客户端；开关未启用或 URL/Token 格式非法时返回 nil。
func configuredSentiment(get func(string) string) *sentimentClient {
	if get("AI_SENTIMENTFLOW_ENABLED") != "1" {
		return nil
	}
	endpoint := strings.TrimSpace(get("AI_SENTIMENTFLOW_URL"))
	token := get("AI_SENTIMENTFLOW_TOKEN")
	// 校验端点为合法 HTTP(S) 基础 URL，且令牌仅包含可见非空白 ASCII 字符，防止头注入。
	if len(endpoint) > 2048 || !ai.ValidHTTPBaseURL(endpoint) || len(token) > 4096 || strings.ContainsFunc(token, func(r rune) bool { return r < '!' || r > '~' }) {
		return nil
	}
	// 禁止自动跟随 HTTP 重定向，避免 Authorization 令牌泄露或被重定向至内网地址。
	return &sentimentClient{endpoint: endpoint, token: token, http: &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

// sentimentTimeout 返回单次情感分析批次允许的最大超时时间。
func sentimentTimeout() time.Duration {
	return time.Duration(sentimentContract.TimeoutMS) * time.Millisecond
}

// validSentimentExcerpt 校验待预测文本摘录非空、为有效 UTF-8 且不超过 400 个 Unicode 字符。
func validSentimentExcerpt(text string) bool {
	return strings.TrimFunc(text, jsTrimSpace) != "" && utf8.ValidString(text) && utf8.RuneCountInString(text) <= 400
}

// available 检查情感客户端是否已配置且当前不处于熔断冷却期内。
func (c *sentimentClient) available() bool {
	if c == nil {
		return false
	}
	c.mutex.Lock()
	defer c.mutex.Unlock()
	return !c.openUntil.After(time.Now())
}

// beginBatch 在发起批量预测前检查熔断器；若冷却期已过则重置失败计数并返回当前 epoch 标识。
func (c *sentimentClient) beginBatch() (uint64, bool) {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	if c.openUntil.After(time.Now()) {
		return 0, false
	}
	if !c.openUntil.IsZero() {
		c.openUntil = time.Time{}
		c.failedBatches = 0
	}
	return c.epoch, true
}

// finishBatch 上报批次执行结果并维护熔断器状态：
// 通过 epoch 忽略跨熔断代次的滞后并发回调；连续失败达到 FailureLimit 时开启冷却期并递增 epoch。
func (c *sentimentClient) finishBatch(epoch uint64, success bool) {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	if epoch != c.epoch {
		return
	}
	if success {
		c.failedBatches = 0
		return
	}
	c.failedBatches++
	if c.failedBatches >= sentimentContract.FailureLimit {
		c.openUntil = time.Now().Add(time.Duration(sentimentContract.CooldownMS) * time.Millisecond)
		c.epoch++
	}
}

// predictBatch 并发预测一批文本的情感信号（最多 MaxSamples 条），任一子请求失败立即取消整批。
// 当全部样本在超时内成功返回时返回结果切片与 true，否则返回 nil 与 false。
func (c *sentimentClient) predictBatch(ctx context.Context, texts []string) ([]sentimentSignal, bool) {
	if c == nil || ctx.Err() != nil || len(texts) == 0 || len(texts) > sentimentContract.MaxSamples {
		return nil, false
	}
	for _, text := range texts {
		if !validSentimentExcerpt(text) {
			return nil, false
		}
	}
	epoch, allowed := c.beginBatch()
	if !allowed {
		return nil, false
	}
	batch, cancel := context.WithTimeout(ctx, sentimentTimeout())
	defer cancel()
	signals := make([]sentimentSignal, len(texts))
	var workers sync.WaitGroup
	for i, text := range texts {
		workers.Go(func() {
			signal, err := c.predict(batch, text)
			if err != nil {
				// 任一样本预测失败即取消共享 batch 上下文，尽早中断其余并发请求。
				cancel()
				return
			}
			signals[i] = signal
		})
	}
	workers.Wait()
	success := batch.Err() == nil
	// 若失败仅源于上游调用方主动取消（context.Canceled），不计入服务端熔断失败次数。
	if !errors.Is(ctx.Err(), context.Canceled) {
		c.finishBatch(epoch, success)
	}
	if !success {
		return nil, false
	}
	return signals, true
}

// predict 向 SentimentFlow 端点发送单条文本的 LSTM 推理请求，并严格校验响应编码与字节上限。
func (c *sentimentClient) predict(ctx context.Context, text string) (sentimentSignal, error) {
	body, err := json.Marshal(struct {
		Text                string `json:"text"`
		Model               string `json:"model"`
		ReturnProbabilities bool   `json:"return_probabilities"`
		IncludeMetadata     bool   `json:"include_metadata"`
	}{Text: text, Model: "lstm"})
	if err != nil {
		return sentimentSignal{}, errSentimentUnavailable
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return sentimentSignal{}, errSentimentUnavailable
	}
	// 清空 GetBody 避免客户端内部重试复用请求体，并显式声明 identity 编码以防范解压炸弹。
	request.GetBody = nil
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept-Encoding", "identity")
	if c.token != "" {
		request.Header.Set("Authorization", "Bearer "+c.token)
	}
	response, err := c.http.Do(request)
	if err != nil {
		return sentimentSignal{}, errSentimentUnavailable
	}
	defer response.Body.Close()
	encoding := response.Header.Get("Content-Encoding")
	if response.StatusCode < 200 || response.StatusCode >= 300 || (encoding != "" && !strings.EqualFold(encoding, "identity")) {
		return sentimentSignal{}, errSentimentUnavailable
	}
	// 多读 1 字节用于精确检测响应体是否超出 MaxReplyBytes 上限。
	payload, err := io.ReadAll(io.LimitReader(response.Body, sentimentContract.MaxReplyBytes+1))
	if err != nil || int64(len(payload)) > sentimentContract.MaxReplyBytes {
		return sentimentSignal{}, errSentimentUnavailable
	}
	return parseSentimentSignal(payload)
}

// parseSentimentSignal 解析并校验情感服务返回的 JSON 响应：
// 兼容可选的 data / prediction 嵌套包装，优先解析规范化 label，未嵌套时回退兼容旧版离散整数 score。
func parseSentimentSignal(payload []byte) (sentimentSignal, error) {
	decoded, valid := ai.DecodeScalarJSON(payload, 16)
	data, object := decoded.(map[string]any)
	if !valid || !object {
		return sentimentSignal{}, errSentimentUnavailable
	}
	if envelope, present := data["data"]; present {
		data, object = envelope.(map[string]any)
		if !object {
			return sentimentSignal{}, errSentimentUnavailable
		}
	}
	prediction, nested := data["prediction"]
	if nested {
		data, object = prediction.(map[string]any)
		if !object {
			return sentimentSignal{}, errSentimentUnavailable
		}
	}
	label := ""
	if raw, present := data["label"]; present {
		text, _ := raw.(string)
		label = sentimentLabels[text]
	} else if !nested {
		// 仅在非 prediction 嵌套响应下兼容旧协议的整数分值索引映射。
		if score, numeric := data["score"].(float64); numeric && score >= 0 && score < float64(len(sentimentContract.OldScores)) && score == float64(int(score)) {
			label = sentimentContract.OldScores[int(score)]
		}
	}
	confidence, numeric := data["confidence"].(float64)
	if label == "" || !numeric || confidence < 0 || confidence > 1 {
		return sentimentSignal{}, errSentimentUnavailable
	}
	return sentimentSignal{Label: label, Confidence: confidence}, nil
}
