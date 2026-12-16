// 本文件实现 /api/ready 服务就绪探针中间件，用于编排层/负载均衡检查后端依赖健康状况。
// 通过进程内并发复用（singleflight）与 2 秒硬截止时间同时探测 Oracle 和 Redis，
// 防止高频探针或探针风暴导致底层连接池耗尽。
package server

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"
)

// readinessTimeout 限制单轮依赖就绪探测的最长等待窗口，超时即判定不可用。
const readinessTimeout = 2 * time.Second

// readinessProbe 承载一次共享的并发探测状态：done 关闭表示探测结束，ready 保存最终健康结论。
type readinessProbe struct {
	done     chan struct{}
	deadline time.Time
	ready    bool
}

// WithReadiness 为 HTTP 处理链挂载 /api/ready 探针路由；
// 若外层已套用 observedHTTP 观测包装器，则将探针插入其内部，保持可观测性日志与指标完整覆盖。
func WithReadiness(next http.Handler, cors CorsPolicy, checkOracle, checkRedis func(context.Context) error) http.Handler {
	if observed, ok := next.(observedHTTP); ok {
		observed.next = withReadiness(observed.next, cors, checkOracle, checkRedis)
		return observed
	}
	return withReadiness(next, cors, checkOracle, checkRedis)
}

// withReadiness 构建带并发合并能力的就绪探针处理器：
// - 非 GET /api/ready 请求原样透传；
// - 并发到达的探针请求共享同一轮 active 后台检查，避免重复冲击 Oracle 与 Redis；
// - Oracle 与 Redis 均在截止时间内无错误返回时输出 200 ready，否则输出 503 unavailable。
func withReadiness(next http.Handler, cors CorsPolicy, checkOracle, checkRedis func(context.Context) error) http.Handler {
	var mu sync.Mutex
	var active *readinessProbe
	// start 返回当前进行中的探测实例；若空闲则启动新协程并发执行两项依赖检查。
	start := func() *readinessProbe {
		mu.Lock()
		defer mu.Unlock()
		if active != nil {
			return active
		}
		probe := &readinessProbe{done: make(chan struct{}), deadline: time.Now().Add(readinessTimeout)}
		active = probe
		go func() {
			// 使用独立于单个 HTTP 请求的 Background 上下文，防止首个客户端断连取消影响其他共享等待者。
			ctx, cancel := context.WithDeadline(context.Background(), probe.deadline)
			defer cancel()
			results := make(chan error, 2)
			go func() { results <- checkOracle(ctx) }()
			go func() { results <- checkRedis(ctx) }()
			first, second := <-results, <-results
			probe.ready = first == nil && second == nil && time.Now().Before(probe.deadline)
			// 持锁关闭 done 并清空 active，保证新请求不会拿到已完成或半关闭的旧探针。
			mu.Lock()
			close(probe.done)
			active = nil
			mu.Unlock()
		}()
		return probe
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.EscapedPath() != "/api/ready" {
			next.ServeHTTP(w, r)
			return
		}
		preflight(w, r, cors)
		probe := start()
		// 将单个请求的等待上限绑定到共享探测的 deadline，并响应客户端提前取消。
		ctx, cancel := context.WithDeadline(r.Context(), probe.deadline)
		defer cancel()
		ready := false
		select {
		case <-probe.done:
			ready = probe.ready
		case <-ctx.Done():
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		status := "ready"
		if !ready {
			status = "unavailable"
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"status": status})
	})
}
