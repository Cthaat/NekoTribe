// observability.go 实现 HTTP 可观测性中间件、Request ID 透传、OpenAPI 路径模板脱敏以及 /metrics 抓取入口。
// 核心流程：加载内嵌可观测性契约与 OpenAPI 路由前缀树 -> 为请求绑定 correlationID 与上下文 telemetry ->
// 监听首个最终响应头记录延迟与结构化日志（适配 SSE/WebSocket 升级）-> 以常量时间 Bearer 令牌校验提供 Prometheus 抓取端点。

package server

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// telemetryPolicy 映射 contracts.Observability JSON 契约，定义请求头名、指标路径、延迟分桶与允许的方法/操作集合。
type telemetryPolicy struct {
	RequestIDHeader, RequestIDPattern, MetricsPath, TokenEnvironmentVariable, ContentType string
	BucketsSeconds                                                                        []float64
	HTTPMethods, AIOperations                                                             []string
	MetricFamilies                                                                        map[string]struct {
		Type string
	}
}

// observabilityPolicy 在包初始化阶段解析并严格校验内嵌契约，配置损坏时立即 panic 快速失败。
var observabilityPolicy = func() telemetryPolicy {
	var p telemetryPolicy
	if json.Unmarshal(contracts.Observability, &p) != nil || p.RequestIDHeader == "" || p.RequestIDPattern == "" ||
		p.MetricsPath != "/metrics" || p.TokenEnvironmentVariable == "" || p.ContentType == "" ||
		len(p.BucketsSeconds) == 0 || !slices.IsSorted(p.BucketsSeconds) ||
		len(p.HTTPMethods) == 0 || len(p.AIOperations) == 0 || len(p.MetricFamilies) == 0 {
		panic("invalid observability contract")
	}
	return p
}()

var requestIDPattern = regexp.MustCompile(observabilityPolicy.RequestIDPattern)
var telemetryLogger = slog.New(slog.NewJSONHandler(os.Stderr, nil))

type requestTelemetryKey struct{}

// requestTelemetry 保存当前请求的关联 ID 与遥测句柄，通过 context 向下游业务与 WebSocket 透传。
type requestTelemetry struct {
	id        string
	telemetry *telemetry
}

// requestTelemetryFrom 从上下文提取请求级遥测上下文；未注入时返回零值结构体。
func requestTelemetryFrom(ctx context.Context) requestTelemetry {
	value, _ := ctx.Value(requestTelemetryKey{}).(requestTelemetry)
	return value
}

// correlationID 优先复用符合正则规范的唯一入站 Request ID，否则生成新的随机 UUID。
func correlationID(header http.Header) string {
	values := header.Values(observabilityPolicy.RequestIDHeader)
	if len(values) == 1 && requestIDPattern.MatchString(values[0]) {
		return values[0]
	}
	id, err := randomUUID()
	if err != nil {
		panic("request ID randomness unavailable")
	}
	return id
}

// observedHTTP 是包裹整个路由树的可观测性 HTTP 中间件。
type observedHTTP struct {
	telemetry *telemetry
	next      http.Handler
}

// ServeHTTP 注入关联 ID、脱敏日志路径、拦截 /metrics 抓取，并在响应首包写出时上报 HTTP 指标与结构化日志。
func (h observedHTTP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	id := correlationID(r.Header)
	w.Header().Set(observabilityPolicy.RequestIDHeader, id)
	ctx := context.WithValue(r.Context(), requestTelemetryKey{}, requestTelemetry{id, h.telemetry})
	path := r.URL.EscapedPath()
	// 先按 OpenAPI 模板表脱敏路径，再针对动态启用的 AI 与知识库路由补充对应模板。
	logPath := safeLogPath(path)
	if h.telemetry.translation && r.Method == http.MethodPost && path == aiTranslationPath {
		logPath = aiTranslationPath
	}
	if _, matched := postSummarySegment(path); h.telemetry.postSummary && r.Method == http.MethodPost && matched {
		logPath = postSummaryTemplate
	}
	if _, matched := channelDigestSegment(path); h.telemetry.channelDigest && r.Method == http.MethodPost && matched {
		logPath = channelDigestTemplate
	}
	if _, doc, template := knowledgeDocsSegments(path); h.telemetry.knowledgeDocs && template != "" && knowledgeDocMethod(r.Method, doc != "") {
		logPath = template
	}
	// 非白名单 HTTP 方法统一归入 OTHER，防止指标标签基数爆炸。
	method := r.Method
	if !slices.Contains(observabilityPolicy.HTTPMethods, method) {
		method = "OTHER"
	}
	writer := &observedResponseWriter{ResponseWriter: w, record: func(status int) {
		elapsed := time.Since(start)
		// /metrics 自身抓取不计入业务 HTTP 请求延迟与计数直方图，但仍输出访问日志。
		if path != observabilityPolicy.MetricsPath {
			h.telemetry.recordHTTP(method, status, elapsed.Seconds())
		}
		h.telemetry.logger.LogAttrs(ctx, slog.LevelInfo, "http.request.completed",
			slog.String("event", "http.request.completed"), slog.String("request_id", id),
			slog.String("method", method), slog.Int("status", status),
			slog.Int64("elapsed_ms", elapsed.Milliseconds()), slog.String("path", logPath))
	}}

	if path == observabilityPolicy.MetricsPath {
		h.telemetry.scrape(writer, r)
	} else {
		h.next.ServeHTTP(writer, r.WithContext(ctx))
	}
	// 若下游未显式写状态码也未劫持连接（如空响应返回），补记默认 200 OK。
	if writer.status == 0 && !writer.hijacked {
		writer.observe(http.StatusOK)
	}
}

// observedResponseWriter 包装底层 http.ResponseWriter，以精确捕获首个最终状态码并透传 Flush/Hijack 能力。
type observedResponseWriter struct {
	http.ResponseWriter
	status   int
	hijacked bool
	record   func(int)
}

// Unwrap 暴露原始 ResponseWriter，支持标准库 http.ResponseController 穿透控制。
func (w *observedResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Record the first final header without waiting for an SSE body or upgraded socket.
// observe 确保每个请求只记录一次最终状态码，忽略重复写入。
func (w *observedResponseWriter) observe(status int) {
	if w.status == 0 {
		w.status = status
		w.record(status)
	}
}

// WriteHeader 仅对 101 协议升级或 >=200 的最终响应触发指标/日志记录，跳过 1xx 临时信息头。
func (w *observedResponseWriter) WriteHeader(status int) {
	w.ResponseWriter.WriteHeader(status)
	if status == http.StatusSwitchingProtocols || status >= 200 {
		w.observe(status)
	}
}

// Write 在未先调用 WriteHeader 时隐式按 200 OK 记录响应状态。
func (w *observedResponseWriter) Write(p []byte) (int, error) {
	w.observe(http.StatusOK)
	return w.ResponseWriter.Write(p)
}

// Flush 实现 http.Flusher，委托给 FlushError 以支持 SSE 流式刷新并立即触发首包观测。
func (w *observedResponseWriter) Flush() { _ = w.FlushError() }

// FlushError 通过 ResponseController 刷出响应缓冲，成功后记录默认 200 状态。
func (w *observedResponseWriter) FlushError() error {
	err := http.NewResponseController(w.ResponseWriter).Flush()
	if err == nil {
		w.observe(http.StatusOK)
	}
	return err
}

// Hijack 委托底层连接劫持（用于 WebSocket 升级），标记 hijacked 避免结束后误补记 200。
func (w *observedResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, buffer, err := http.NewResponseController(w.ResponseWriter).Hijack()
	w.hijacked = err == nil
	return conn, buffer, err
}

// scrape 处理 /metrics 抓取请求：未配置令牌或非 GET 时返回 404，校验 Bearer Token 摘要一致后输出指标文本。
func (t *telemetry) scrape(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet || !t.metricsEnabled {
		http.NotFound(w, r)
		return
	}
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	token, bearer := strings.CutPrefix(values[0], "Bearer ")
	// 对入站令牌做 SHA-256 后执行常量时间比较，规避长度与逐字节时序泄漏。
	digest := sha256.Sum256([]byte(token))
	if !bearer || subtle.ConstantTimeCompare(digest[:], t.scrapeToken[:]) != 1 {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", observabilityPolicy.ContentType)
	_, _ = io.WriteString(w, t.renderMetrics())
}

// Templates are from the contract, and never include request values.
// logPathNode 表示 OpenAPI 路径模板前缀树节点，区分静态路径段 children 与路径参数通配段 param。
type logPathNode struct {
	children map[string]*logPathNode
	param    *logPathNode
	template string
}

// logPaths 在包初始化时从 OpenAPI v2 契约构建路径模板前缀树，用于 O(路径段数) 脱敏匹配。
var logPaths = func() *logPathNode {
	var spec struct{ Paths map[string]json.RawMessage }
	if json.Unmarshal(contracts.V2OpenAPI, &spec) != nil || len(spec.Paths) == 0 {
		panic("invalid OpenAPI paths")
	}
	root := &logPathNode{}
	for path := range spec.Paths {
		node := root
		for segment := range strings.SplitSeq(strings.TrimPrefix(path, "/"), "/") {
			if strings.HasPrefix(segment, "{") && strings.HasSuffix(segment, "}") {
				if node.param == nil {
					node.param = &logPathNode{}
				}
				node = node.param
				continue
			}
			if node.children == nil {
				node.children = make(map[string]*logPathNode)
			}
			if node.children[segment] == nil {
				node.children[segment] = &logPathNode{}
			}
			node = node.children[segment]
		}
		node.template = path
	}
	return root
}()

// safeLogPath 将实际请求路径归一化为低基数安全日志模板；超长或未匹配契约的路径统一折算为 /{unmatched}。
func safeLogPath(path string) string {
	switch path {
	case "/api/health", "/api/ready", "/_ws", "/metrics":
		return path
	}
	if strings.HasPrefix(path, "/storage/") {
		return "/storage/{path}"
	}
	if len(path) <= 4096 {
		if template := logPaths.find(strings.Split(strings.TrimPrefix(path, "/"), "/")); template != "" {
			return template
		}
	}
	return "/{unmatched}"
}

// find 在路径前缀树中递归查找匹配模板：静态字面量段优先于 {param} 参数段，且参数段不匹配空段。
func (n *logPathNode) find(segments []string) string {
	if n == nil {
		return ""
	}
	if len(segments) == 0 {
		return n.template
	}
	if template := n.children[segments[0]].find(segments[1:]); template != "" {
		return template
	}
	if segments[0] != "" {
		return n.param.find(segments[1:])
	}
	return ""
}

// telemetry 汇总服务端遥测运行态，包括特性开关、结构化日志器、Oracle 连接池与内存指标集。
type telemetry struct {
	translation    bool
	postSummary    bool
	channelDigest  bool
	knowledgeDocs  bool
	logger         *slog.Logger
	oracle         *sql.DB
	scrapeToken    [sha256.Size]byte
	metricsEnabled bool
	metrics        telemetryMetrics
}

// newTelemetry 创建遥测实例；当 token 非空时启用 /metrics 端点并仅保存其 SHA-256 摘要。
func newTelemetry(token string) *telemetry {
	return &telemetry{logger: telemetryLogger, metricsEnabled: token != "",
		scrapeToken: sha256.Sum256([]byte(token)), metrics: newTelemetryMetrics()}
}
