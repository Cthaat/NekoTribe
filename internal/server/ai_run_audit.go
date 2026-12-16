// ai_run_audit.go 提供单次 AI 执行的结构化审计与遥测打点能力。
// 追踪操作类型、执行阶段、配置版本、技能代次、选择策略、工具调用计数及总耗时，
// 并在运行结束时根据结果与错误类型归类 outcome，同步输出 slog 日志与监控指标。
package server

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

// aiRunAudit 记录单次 AI 调用生命周期内的关键审计元数据与起始时间。
type aiRunAudit struct {
	operation       string
	stage           string
	configRevision  int64
	skillGeneration int64
	skillSelection  string
	toolCount       int
	startedAt       time.Time
}

// newAIRunAudit 初始化一次 AI 运行审计上下文，默认起点阶段为 validation、技能选择模式为 purpose-default。
func newAIRunAudit(operation string, skillGeneration int64) aiRunAudit {
	return aiRunAudit{operation: operation, stage: "validation", skillGeneration: skillGeneration, skillSelection: "purpose-default", startedAt: time.Now()}
}

// finish 以是否产出会话消息作为成功标志，收尾并上报本次 AI 执行审计记录。
func (audit *aiRunAudit) finish(ctx context.Context, message *conversationMessage, err error) {
	audit.finishResult(ctx, message != nil, err)
}

// finishResult 根据生成状态、上下文取消状态与配额错误类型判定最终 outcome，
// 将耗时与元数据写入结构化事件日志（ai.run）及请求级遥测指标。
func (audit *aiRunAudit) finishResult(ctx context.Context, generated bool, err error) {
	// 按优先级归类执行结果：成功生成 > 证据不足 > 上下文取消 > 配额耗尽 > 配额不可用 > 通用失败。
	outcome := "failed"
	var exhausted aiQuotaExceeded
	switch {
	case generated:
		outcome = "generated"
	case err == nil:
		outcome = "insufficient_evidence"
	case ctx.Err() != nil:
		outcome = "cancelled"
	case errors.As(err, &exhausted):
		outcome = "quota_exhausted"
	case errors.Is(err, errAIQuotaUnavailable):
		outcome = "quota_unavailable"
	}
	elapsed := time.Since(audit.startedAt)
	request := requestTelemetryFrom(ctx)
	attrs := []slog.Attr{
		slog.String("event", "ai.run"), slog.Int("version", 1), slog.String("operation", audit.operation),
		slog.String("stage", audit.stage), slog.String("outcome", outcome), slog.Int64("config_revision", audit.configRevision),
		slog.Int64("skill_generation", audit.skillGeneration), slog.String("skill_selection", audit.skillSelection),
		slog.Int("tool_count", audit.toolCount), slog.Int64("elapsed_ms", elapsed.Milliseconds()),
	}
	// 优先使用请求上下文携带的 logger 与遥测收集器，缺失时退回全局 telemetryLogger。
	logger := telemetryLogger
	if request.id != "" {
		attrs = append(attrs, slog.String("request_id", request.id))
	}
	if request.telemetry != nil {
		logger = request.telemetry.logger
		request.telemetry.recordAI(audit.operation, outcome, elapsed.Seconds())
	}
	logger.LogAttrs(ctx, slog.LevelInfo, "ai.run", attrs...)
}
