// observability_metrics.go 实现无第三方依赖的进程内指标存储与 Prometheus Exposition 文本格式渲染。
// 覆盖维度：HTTP 请求计数与耗时直方图、Oracle 连接池状态、Redis 缓存结果、WebSocket 活跃连接/频道数以及 AI 调用结果/耗时/配额拒绝数。
// 并发策略：全部写操作与渲染快照由 telemetryMetrics.mu 保护，确保并发上报和 /metrics 抓取数据一致。

package server

import (
	"cmp"
	"database/sql"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
)

// latencyHistogram 记录非累积单桶计数与样本总和，渲染时按需前缀求和输出 Prometheus 累积直方图。
type latencyHistogram struct {
	buckets []uint64
	count   uint64
	sum     float64
}

// observe 将单次耗时（秒）落入首个大于等于观测值的分桶并累加总次数与总耗时。
func (h *latencyHistogram) observe(seconds float64) {
	if h.buckets == nil {
		h.buckets = make([]uint64, len(observabilityPolicy.BucketsSeconds))
	}
	// 利用有序分桶边界二分定位最小匹配桶；超出最大边界的样本仅计入总 count（即 +Inf 桶）。
	first := sort.SearchFloat64s(observabilityPolicy.BucketsSeconds, seconds)
	if first < len(h.buckets) {
		h.buckets[first]++
	}
	h.count++
	h.sum += seconds
}

// render 将直方图序列化为 Prometheus _bucket / _count / _sum 文本行并追加到 out。
func (h latencyHistogram) render(out *strings.Builder, metric, labels string) {
	var cumulative uint64
	for i, boundary := range observabilityPolicy.BucketsSeconds {
		if len(h.buckets) > i {
			cumulative += h.buckets[i]
		}
		fmt.Fprintf(out, "%s_bucket{%s,le=%q} %d\n", metric, labels, fmt.Sprint(boundary), cumulative)
	}
	fmt.Fprintf(out, "%s_bucket{%s,le=\"+Inf\"} %d\n", metric, labels, h.count)
	fmt.Fprintf(out, "%s_count{%s} %d\n%s_sum{%s} %g\n", metric, labels, h.count, metric, labels, h.sum)
}

// httpMetricKey 以归一化 HTTP 方法与状态码作为 HTTP 指标的聚合键。
type httpMetricKey struct {
	method string
	status int
}

// aiRunMetrics 统计单类 AI 操作的耗时直方图、结果分类计数与配额拒绝计数。
type aiRunMetrics struct {
	duration                    latencyHistogram
	success, failure, cancelled uint64
	quota                       uint64
}

// telemetryMetrics 聚合所有内存指标状态，由单一互斥锁 mu 保护并发读写。
type telemetryMetrics struct {
	mu                sync.Mutex
	http              map[httpMetricKey]*latencyHistogram
	ai                map[string]*aiRunMetrics
	cache             map[string]uint64
	socketConnections int
	socketChannels    map[int64]int
}

// newTelemetryMetrics 初始化指标容器，并按契约预创建所有 AI 操作条目以保证零值序列可见。
func newTelemetryMetrics() telemetryMetrics {
	ai := make(map[string]*aiRunMetrics, len(observabilityPolicy.AIOperations))
	for _, op := range observabilityPolicy.AIOperations {
		ai[op] = &aiRunMetrics{}
	}
	return telemetryMetrics{http: make(map[httpMetricKey]*latencyHistogram), ai: ai,
		cache: make(map[string]uint64, 3), socketChannels: make(map[int64]int)}
}

// recordHTTP 记录单次合法 HTTP 状态码（100..599）的请求计数与耗时样本。
func (t *telemetry) recordHTTP(method string, status int, elapsed float64) {
	if status < 100 || status > 599 {
		return
	}
	t.metrics.mu.Lock()
	defer t.metrics.mu.Unlock()
	key := httpMetricKey{method, status}
	if t.metrics.http[key] == nil {
		t.metrics.http[key] = &latencyHistogram{}
	}
	t.metrics.http[key].observe(elapsed)
}

// recordAI 记录白名单内 AI 操作的执行耗时与结果分类（配额拒绝同时计入 quota 与 failure）。
func (t *telemetry) recordAI(operation, outcome string, elapsed float64) {
	if t == nil {
		return
	}
	t.metrics.mu.Lock()
	defer t.metrics.mu.Unlock()
	run := t.metrics.ai[operation]
	if run == nil {
		return
	}
	run.duration.observe(elapsed)
	switch outcome {
	case "generated", "insufficient_evidence":
		run.success++
	case "cancelled":
		run.cancelled++
	case "quota_exhausted", "quota_unavailable":
		run.quota++
		run.failure++
	default:
		run.failure++
	}
}

// recordCache 累加 Redis 缓存操作结果计数（hit / miss / degraded）。
func (t *telemetry) recordCache(result string) {
	if t == nil {
		return
	}
	t.metrics.mu.Lock()
	defer t.metrics.mu.Unlock()
	t.metrics.cache[result]++
}

// changeSocketConnections 按增量更新当前活跃 WebSocket 连接数。
func (t *telemetry) changeSocketConnections(delta int) {
	if t == nil {
		return
	}
	t.metrics.mu.Lock()
	defer t.metrics.mu.Unlock()
	t.metrics.socketConnections += delta
}

// changeSocketChannel 更新指定聊天频道的在线订阅计数；订阅数归零时移除键以精确反映活跃频道总数。
func (t *telemetry) changeSocketChannel(channelID int64, delta int) {
	if t == nil {
		return
	}
	t.metrics.mu.Lock()
	defer t.metrics.mu.Unlock()
	count := t.metrics.socketChannels[channelID] + delta
	if count <= 0 {
		delete(t.metrics.socketChannels, channelID)
	} else {
		t.metrics.socketChannels[channelID] = count
	}
}

// metricType 从契约配置输出指定指标家族的 Prometheus # TYPE 元数据行。
func metricType(out *strings.Builder, name string) {
	fmt.Fprintf(out, "# TYPE %s %s\n", name, observabilityPolicy.MetricFamilies[name].Type)
}

// renderMetrics 采集数据库实时连接池快照并在持锁状态下按确定性顺序渲染全部 Prometheus 指标文本。
func (t *telemetry) renderMetrics() string {
	const (
		httpCount    = "nekotribe_http_requests_total"
		httpDuration = "nekotribe_http_request_duration_seconds"
		oraclePool   = "nekotribe_oracle_pool_connections"
		cacheCount   = "nekotribe_redis_operations_total"
		socketCount  = "nekotribe_websocket_connections"
		channelCount = "nekotribe_websocket_channels"
		aiCount      = "nekotribe_ai_requests_total"
		aiDuration   = "nekotribe_ai_request_duration_seconds"
		aiQuota      = "nekotribe_ai_quota_rejections_total"
	)
	var out strings.Builder
	// 在获取指标互斥锁前读取 Oracle 连接池统计，避免锁嵌套。
	var pool sql.DBStats
	if t.oracle != nil {
		pool = t.oracle.Stats()
	}
	m := &t.metrics
	m.mu.Lock()
	defer m.mu.Unlock()

	// 对 HTTP 维度键按 (method, status) 稳定排序，确保抓取输出顺序可复现。
	keys := make([]httpMetricKey, 0, len(m.http))
	for key := range m.http {
		keys = append(keys, key)
	}
	slices.SortFunc(keys, func(a, b httpMetricKey) int {
		if byMethod := cmp.Compare(a.method, b.method); byMethod != 0 {
			return byMethod
		}
		return cmp.Compare(a.status, b.status)
	})
	metricType(&out, httpCount)
	for _, key := range keys {
		fmt.Fprintf(&out, "%s{%s} %d\n", httpCount, key.labels(), m.http[key].count)
	}
	metricType(&out, httpDuration)
	for _, key := range keys {
		m.http[key].render(&out, httpDuration, key.labels())
	}
	metricType(&out, oraclePool)
	fmt.Fprintf(&out, "%s{state=\"open\"} %d\n%s{state=\"in_use\"} %d\n%s{state=\"idle\"} %d\n",
		oraclePool, pool.OpenConnections, oraclePool, pool.InUse, oraclePool, pool.Idle)
	metricType(&out, cacheCount)
	for _, result := range []string{"hit", "miss", "degraded"} {
		fmt.Fprintf(&out, "%s{result=%q} %d\n", cacheCount, result, m.cache[result])
	}
	metricType(&out, socketCount)
	fmt.Fprintf(&out, "%s %d\n", socketCount, m.socketConnections)
	metricType(&out, channelCount)
	fmt.Fprintf(&out, "%s %d\n", channelCount, len(m.socketChannels))
	metricType(&out, aiCount)
	for _, op := range observabilityPolicy.AIOperations {
		run := m.ai[op]
		fmt.Fprintf(&out, "%s{operation=%q,result=\"success\"} %d\n%s{operation=%q,result=\"failure\"} %d\n%s{operation=%q,result=\"cancelled\"} %d\n",
			aiCount, op, run.success, aiCount, op, run.failure, aiCount, op, run.cancelled)
	}
	metricType(&out, aiDuration)
	for _, op := range observabilityPolicy.AIOperations {
		m.ai[op].duration.render(&out, aiDuration, fmt.Sprintf("operation=%q", op))
	}
	metricType(&out, aiQuota)
	for _, op := range observabilityPolicy.AIOperations {
		fmt.Fprintf(&out, "%s{operation=%q} %d\n", aiQuota, op, m.ai[op].quota)
	}
	return out.String()
}

// labels 生成 HTTP 指标对应的 Prometheus 标签片段。
func (k httpMetricKey) labels() string {
	return fmt.Sprintf("method=%q,status=\"%d\"", k.method, k.status)
}
