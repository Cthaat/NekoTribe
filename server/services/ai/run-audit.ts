/**
 * AI 单次执行审计与可观测性追踪器：记录任务所处阶段、模型配置修订号、技能代次、
 * 工具调用次数与执行耗时，并在收口时同步上报监控指标（`observeAi`）与结构化审计日志。
 */
import type { H3Event } from 'h3';
import { getRequestLogContext, logInfo } from '~/server/utils/logging';
import { AiQuotaError } from '~/server/utils/ai-model-quota';
import { observeAi, type AiOperation } from '../../utils/observability';

/** AI 流水线所处的当前阶段，用于在失败日志中定位故障环节。 */
export type AiRunStage = 'validation' | 'configuration' | 'quota' | 'proposal' | 'evidence' | 'inference' | 'persist';
/** AI 运行最终收口结局分类。 */
type AiRunOutcome = 'generated' | 'insufficient_evidence' | 'quota_exhausted' | 'quota_unavailable' | 'cancelled' | 'failed';

/**
 * 单次 AI 请求生命周期审计对象。
 * 由各 AI 编排服务在入口创建，随着流程推进更新 `stage`/`configRevision`/`toolCount`，
 * 并在正常结束或异常捕获时调用 `finish` 或 `fail` 完成埋点。
 */
export class AiRunAudit {
  stage: AiRunStage = 'validation';
  configRevision = 0;
  toolCount = 0;
  private readonly startedAt = performance.now();
  private readonly requestId: string | undefined;

  constructor(event: H3Event, private readonly operation: AiOperation, private readonly skillGeneration: number,
    private readonly skillSelection: 'explicit' | 'purpose-default' = 'purpose-default') {
    this.requestId = getRequestLogContext(event)?.requestId;
  }

  /**
   * 结束本次运行审计：计算单调耗时，向指标系统上报归类结果，并写出 `ai.run` 结构化日志。
   * 业务上证据不足（`insufficient_evidence`）仍归类为指标侧 `success`，避免污染错误率告警。
   */
  finish(outcome: AiRunOutcome) {
    const elapsed = performance.now() - this.startedAt;
    const result = outcome === 'generated' || outcome === 'insufficient_evidence' ? 'success'
      : outcome === 'cancelled' ? 'cancelled' : 'failure';
    observeAi(this.operation, result, elapsed / 1000, outcome === 'quota_exhausted' || outcome === 'quota_unavailable');
    logInfo('ai', {
      event: 'ai.run', version: 1, operation: this.operation, stage: this.stage, outcome,
      ...(this.requestId ? { request_id: this.requestId } : {}),
      config_revision: this.configRevision, skill_generation: this.skillGeneration,
      skill_selection: this.skillSelection,
      tool_count: this.toolCount, elapsed_ms: Math.floor(elapsed),
    });
  }

  /**
   * 按异常类型与中止信号自动归类失败结局：优先判定客户端取消，其次区分限流耗尽与限流不可用。
   */
  fail(error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) this.finish('cancelled');
    else if (error instanceof AiQuotaError) {
      this.finish(error.retryAfter === null ? 'quota_unavailable' : 'quota_exhausted');
    } else this.finish('failed');
  }
}
