// AI 功能与推理配置可用性查询服务。
// 汇总数据库技能注册表开关与模型路由配置（含 API Key 环境变量检查），
// 对上游 HTTP 路由提供配置快照与统一 503 降级错误构造。

import { createError } from 'h3';
import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import { v2Auth, v2Ok } from '~/server/utils/v2';
import { loadSkillRegistry } from './skill-config-store';
import { configuredModelRouter, MAX_STORED_MODEL_REVISION } from './model-source';
import type { SkillRegistry } from './skill-selection';

// 各 AI 能力的用户侧开关集合；异常时全部回落为不可用。
type Flags = ReturnType<SkillRegistry['userAvailability']>;
const unavailable: Flags = { knowledge: false, writing: false, group: false, moderation: false };

/**
 * 结合技能开关与模型路由配置，评估各 AI 能力当前是否具备推理条件。
 * 若配置版本超出受支持上限或任一校验步骤抛出异常，统一降级为全不可用快照。
 */
export async function readInferenceAvailability(skills: Flags) {
  const unconfigured = { inference: unavailable, model_config_revision: null };
  try {
    const router = await configuredModelRouter();
    // 使用 knowledge 角色读取当前生效的模型配置修订号作为整体版本基准。
    const revision = router.select('knowledge').configurationRevision;
    if (revision > MAX_STORED_MODEL_REVISION) return unconfigured;
    // 单项能力可用需同时满足：技能已启用、模型无需密钥或对应环境变量为有效可见 ASCII。
    const configured = (feature: keyof Flags) => {
      if (!skills[feature]) return false;
      // group 运营助手在模型路由中复用 agent 角色配置。
      const role = feature === 'group' ? 'agent' : feature;
      const model = router.select(role);
      return model.apiKeyEnv === null || /^[\x21-\x7e]+$/.test(process.env[model.apiKeyEnv] ?? '');
    };
    return {
      inference: {
        knowledge: configured('knowledge'), writing: configured('writing'),
        group: configured('group'), moderation: configured('moderation')
      },
      model_config_revision: revision
    };
  } catch {
    return unconfigured;
  }
}

/** 构造 AI 配置不可用时的标准 50301 业务错误。 */
export function unavailableAIConfiguration() {
  return createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: { code: 50301, message: '服务暂不可用，请稍后重试。', data: null, meta: null }
  });
}

/** Status is a configuration snapshot, not a model health or authorization grant. */
// 鉴权后读取当前技能注册表，返回面向前端的 AI 能力开关快照。
export async function readAIAvailability(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  try {
    const { registry } = await loadSkillRegistry(event, connection);
    return v2Ok(registry.userAvailability());
  } catch {
    throw unavailableAIConfiguration();
  }
}
