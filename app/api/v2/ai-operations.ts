// 审核/管理后台 AI 运维监控客户端：查询当前后端运行态下的模型状态、全局配额、向量索引进度与反馈指标。
import { v2RequestData } from './client';

// AI 运维态势快照，涵盖当前后端实现类型、模型配置修订号、节点、配额、索引及技能生效代次
export interface AiOperations {
  backend: 'nuxt' | 'go' | 'rust';
  model_config_revision: number | null;
  nodes: string[];
  models: { purpose: string; provider_id: string | null; model_id: string | null; model_version: string | null; state: string }[];
  global_quota: { used_units: number | null; limit_units: number | null; window_seconds: number };
  index: { point_count: number; phase: string | null; last_success_at: number | null; next_at: number | null } | null;
  feedback: AiFeedback[];
  skills: { generation: number; items: { id: string; purpose: string; version: number; enabled: boolean }[] } | null;
}

// 按模型与配置修订号聚合的审核建议反馈统计（用于评估建议准确率）
export interface AiFeedback {
  model_id: string | null;
  model_version: string | null;
  config_revision: number | null;
  helpful: number;
  incorrect: number;
  insufficient: number;
  accuracy: number | null;
}

// 拉取审核后台 AI 运维监控快照（需要审核/管理员权限）
export function getAiOperations(signal?: AbortSignal) {
  return v2RequestData<AiOperations>('/api/v2/moderation/ai/operations', { signal });
}
