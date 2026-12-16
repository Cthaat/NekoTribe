/**
 * AI 运维状态聚合服务：向具备审核权限的管理员提供模型可用性探测、知识库索引健康度、
 * 历史反馈准确率、全局配额及技能注册表状态的统一快照。
 * 上游由运营/运维接口调用，下游依赖模型路由、Redis 配额与外部索引服务。
 */
import { setResponseHeader, type H3Event } from 'h3';
import contract from '../../../specifications/requirements/ai-operations.json';
import { requireModerationAccess } from '~/server/services/v2/moderation';
import { safeV2Action } from '~/server/utils/auth-entry-errors';
import { readAiServiceQuota } from '~/server/utils/ai-model-quota';
import { v2Auth, v2Ok, v2Rows, v2WithConnection } from '~/server/utils/v2';
import { normalizeAiHttpBaseUrl, type AiModelSelection } from './model-configuration';
import { configuredModelRouter } from './model-source';
import { loadSkillRegistry } from './skill-config-store';
import { summarizeAISkills } from './skill-selection';

/** 单个业务角色对应模型的实时健康状态。 */
type ModelState = 'unconfigured' | 'missing_credential' | 'unreachable' | 'model_unavailable' | 'ready';

/**
 * 探测模型提供方当前已加载/可用的模型名称集合。
 * Ollama 使用 `/api/tags`，其余 OpenAI 兼容端点使用 `/models`，并禁用重定向与设置超时。
 */
async function modelNames(model: AiModelSelection, key?: string) {
  const ollama = model.adapter === 'ollama';
  const response = await fetch(model.baseUrl.replace(/\/+$/, '') + (ollama ? '/api/tags' : '/models'), {
    redirect: 'error',
    signal: AbortSignal.timeout(contract.healthTimeoutMilliseconds),
    headers: key ? { Authorization: `Bearer ${key}` } : {}
  });
  if (!response.ok) {
    // 非 2xx 响应需主动取消响应体流以释放底层连接。
    await response.body?.cancel();
    throw new Error('Provider unavailable');
  }
  const result = await response.json() as { models?: { name: string }[]; data?: { id: string }[] };
  return new Set(ollama ? result.models?.map(item => item.name) : result.data?.map(item => item.id));
}

/**
 * 并发巡检契约中定义的所有模型角色状态。
 * 同一 `providerId` 在单次巡检中复用探活 Promise，避免对同一上游发起重复请求。
 */
async function modelStatus() {
  const router = await configuredModelRouter().catch(() => null);
  const providers = new Map<string, Promise<Set<string> | null>>();
  const models = await Promise.all(contract.roles.map(async purpose => {
    // 群组场景在路由器中复用 `agent` 角色配置。
    const model = router?.select(purpose === 'group' ? 'agent' : purpose);
    let state: ModelState = 'unconfigured';
    if (model) {
      const key = model.apiKeyEnv ? process.env[model.apiKeyEnv] : undefined;
      if (model.apiKeyEnv && !key) {
        state = 'missing_credential';
      } else {
        // 按提供方维度去重探活，异常吞并为 null 以映射为 `unreachable`。
        if (!providers.has(model.providerId)) providers.set(model.providerId, modelNames(model, key).catch(() => null));
        const names = await providers.get(model.providerId);
        state = !names ? 'unreachable' : names.has(model.model) ? 'ready' : 'model_unavailable';
      }
    }
    return {
      purpose, provider_id: model?.providerId ?? null, model_id: model?.profileId ?? null,
      model_version: model?.modelVersion ?? null, state
    };
  }));
  return {
    model_config_revision: router?.select('knowledge').configurationRevision ?? null,
    nodes: [...new Set(models.flatMap(model => model.provider_id ? [model.provider_id] : []))],
    models
  };
}

/**
 * 查询外部知识库向量索引服务的运行状态。
 * 未配置地址/令牌、响应版本不为 1、未就绪或关键整数字段非法时均降级返回 null。
 */
async function indexStatus() {
  const address = process.env.AI_KNOWLEDGE_INDEX_URL;
  const token = process.env.AI_INDEX_SERVICE_TOKEN;
  if (!address || !token) return null;
  try {
    const response = await fetch(normalizeAiHttpBaseUrl(address) + contract.indexStatusPath, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(contract.indexTimeoutMilliseconds)
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const { version, ready, status } = await response.json() as {
      version: number; ready: boolean;
      status?: { point_count: number; phase: string | null; last_success_at: number | null; next_at: number | null };
    };
    if (version !== 1 || !ready || !status || !Number.isSafeInteger(status.point_count)) return null;
    // 仅放行契约白名单内的同步阶段枚举值，防止透传未知字符串。
    const phase = ['syncing', 'pruning', 'waiting', 'stopped'].find(phase => phase === status.phase) ?? null;
    const time = (value: number | null) => Number.isSafeInteger(value) ? value : null;
    return { point_count: status.point_count, phase, last_success_at: time(status.last_success_at), next_at: time(status.next_at) };
  } catch {
    return null;
  }
}

/**
 * 读取 AI 运维总览数据的路由处理入口。
 * 强制禁止缓存并校验管理员审核权限；先释放数据库连接，再并发拉取外部模型、配额和索引状态。
 */
export async function readAiOperations(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  v2Auth(event);
  return safeV2Action(async () => {
    const { data } = await v2WithConnection(event, async connection => {
      await requireModerationAccess(event, connection);
      const rows = await v2Rows(connection, contract.feedbackSql);
      // 汇总各模型版本与配置修订号对应的反馈数据，并计算有效样本准确率。
      const feedback = rows.map(row => {
        const helpful = Number(row.HELPFUL);
        const incorrect = Number(row.INCORRECT);
        return {
          model_id: row.MODEL_ID ?? null, model_version: row.MODEL_VERSION ?? null, config_revision: row.CONFIG_REVISION ?? null,
          helpful, incorrect, insufficient: Number(row.INSUFFICIENT),
          accuracy: helpful + incorrect ? helpful / (helpful + incorrect) : null
        };
      });
      // 技能注册表读取失败不阻断整体运维状态返回，降级为 null。
      const config = await loadSkillRegistry(event, connection).catch(() => null);
      const skills = config ? {
        generation: config.generation,
        items: summarizeAISkills(config.registry.userAvailability()).map(({ id, purpose, version, enabled }) => ({ id, purpose, version, enabled }))
      } : null;
      return v2Ok({ feedback, skills });
    });
    // 在关闭数据库连接后并发探测外部服务，避免慢网络请求长时间占用连接池。
    const [models, global_quota, index] = await Promise.all([
      modelStatus(), readAiServiceQuota(event.context.aiQuotaRedis), indexStatus()
    ]);
    return v2Ok({ backend: 'nuxt', ...models, global_quota, index, ...data });
  });
}
