// AI 功能可用性查询客户端：请求并严格校验 /api/v2/ai/availability 的开关、技能清单与推理就绪状态，
// 供上游写作/知识库/群组草稿/审核建议等工作流判断是否允许发起 AI 请求。
import { v2RequestData } from './client';
import type { AiAvailability, AiAvailabilityState, AiSkillPurpose, AiSkillSummary } from '@/services/ai-writing-controller';

// 各 AI 业务用途与后端约定的固定技能 ID 映射，用于校验技能列表完整性且防错配
const skillIds = {
  knowledge: 'knowledge-answer',
  writing: 'writing-draft',
  group: 'group-brief',
  moderation: 'moderation-advice'
} satisfies Record<AiSkillPurpose, string>;

// 解析并校验服务端返回的技能摘要列表：要求覆盖全部 4 类用途、无重复、版本号为正安全整数，
// 且每项 enabled 必须与顶层功能开关保持一致
function readSkills(value: unknown, flags: AiAvailability): AiSkillSummary[] {
  if (!Array.isArray(value) || value.length !== Object.keys(skillIds).length) throw new Error('Invalid AI availability skills');
  const skills = new Map<AiSkillPurpose, AiSkillSummary>();
  for (const item of value as unknown[]) {
    // 校验元素结构与 purpose 归属（使用 Object.hasOwn 避免原型链属性误判）
    if (!item || typeof item !== 'object' || Array.isArray(item) || !('purpose' in item) ||
      typeof item.purpose !== 'string' || !Object.hasOwn(skillIds, item.purpose)) {
      throw new Error('Invalid AI availability skills');
    }
    const purpose = item.purpose as AiSkillPurpose;
    // 校验用途去重、固定 skillId 匹配、合法版本号及开关一致性
    if (skills.has(purpose) || !('id' in item) || item.id !== skillIds[purpose] ||
      !('version' in item) || typeof item.version !== 'number' || !Number.isSafeInteger(item.version) || item.version < 1 ||
      !('enabled' in item) || typeof item.enabled !== 'boolean' || item.enabled !== flags[purpose]) {
      throw new Error('Invalid AI availability skills');
    }
    const explicitSelection = 'explicit_selection' in item ? item.explicit_selection : undefined;
    if ('explicit_selection' in item && typeof explicitSelection !== 'boolean') {
      throw new Error('Invalid AI availability skills');
    }
    skills.set(purpose, {
      id: item.id, purpose, version: item.version, enabled: item.enabled,
      ...(typeof explicitSelection === 'boolean' ? { explicitSelection } : {})
    });
  }
  return [...skills.values()];
}

// 提取可选的群组草稿与审核建议开关字段，若字段存在则强制要求为布尔值
function optionalWorkflowFlags(data: object): Pick<AiAvailability, 'group' | 'moderation'> {
  const flags: Pick<AiAvailability, 'group' | 'moderation'> = {};
  for (const name of ['group', 'moderation'] as const) {
    if (!(name in data)) continue;
    const value: unknown = Reflect.get(data, name);
    if (typeof value !== 'boolean') throw new Error('Invalid AI availability');
    flags[name] = value;
  }
  return flags;
}

// 获取当前站点 AI 各业务开关、模型配置修订号、技能清单及底层推理就绪状态
export async function getAiAvailability(signal?: AbortSignal): Promise<AiAvailability> {
  const data = await v2RequestData<unknown>('/api/v2/ai/availability', { method: 'GET', signal });
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !('knowledge' in data) || typeof data.knowledge !== 'boolean' ||
      !('writing' in data) || typeof data.writing !== 'boolean') {
    throw new Error('Invalid AI availability');
  }
  const flags: AiAvailability = { knowledge: data.knowledge, writing: data.writing, ...optionalWorkflowFlags(data) };
  // 模型配置修订号为可选正整数，用于前端感知配置变更或做审计展示
  if ('model_config_revision' in data && data.model_config_revision !== null) {
    const revision = data.model_config_revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || revision > 999_999_999_999_999) {
      throw new Error('Invalid AI availability model configuration revision');
    }
    flags.modelConfigRevision = revision;
  }
  if ('skills' in data) flags.skills = readSkills(data.skills, flags);
  // 未返回 inference 字段时说明无需区分“功能已开但未配置推理模型”，直接返回顶层开关
  if (!('inference' in data)) return flags;
  const inference = data.inference;
  if (!inference || typeof inference !== 'object' || Array.isArray(inference) ||
      !('knowledge' in inference) || typeof inference.knowledge !== 'boolean' ||
      !('writing' in inference) || typeof inference.writing !== 'boolean') {
    throw new Error('Invalid AI availability');
  }
  return { ...flags, inference: { knowledge: inference.knowledge, writing: inference.writing, ...optionalWorkflowFlags(inference) } };
}

// 综合功能总开关与推理层就绪状态，判定群组/审核 AI 工作流的可用态：
// 总开关关闭为 disabled，功能开启但未配置推理后端为 unconfigured，其余为 enabled
export function aiWorkflowAvailability(
  flags: AiAvailability,
  workflow: 'group' | 'moderation'
): AiAvailabilityState {
  if (flags[workflow] === false) return 'disabled';
  return flags.inference?.[workflow] === false ? 'unconfigured' : 'enabled';
}
