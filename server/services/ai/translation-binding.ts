/**
 * 文本类 AI 能力（翻译/帖子摘要）审批模型绑定服务：
 * 基于部署期钉住的配置 SHA-256 摘要、文本模型档位与环境变量凭据解析受信任模型，
 * 并提供推理前后的一致性二次复核，杜绝配置漂移或回落到未审批提供方。
 */
import { createHash } from 'node:crypto';
import type { AiModelSelection } from './model-configuration';
import { parseModelConfigBytes, readModelConfigFile } from './model-source';
import { v2ServiceUnavailable } from '../../utils/auth-entry-errors';

/** 经审批摘要验证通过后的文本模型绑定快照。 */
interface ApprovedTextBinding {
  digest: string;
  selection: AiModelSelection;
  credential: string | undefined;
}

// Pin the deployment-approved config bytes and profile. Do not use a last-good
// file revision or any member provider as evidence of translation approval.
/**
 * 校验并解析指定 `profile` 与 `approvedDigest` 对应的受审批文本模型配置。
 * 优先读取 `AI_MODEL_CONFIG_FILE`，否则解析内联 `AI_MODEL_CONFIG_JSON`；
 * 严格比对原始字节 SHA-256 及必填 API Key 的可见 ASCII 格式，任一异常均抛 503。
 */
export async function approvedTextBinding(profile: string | undefined, approvedDigest: string | undefined): Promise<ApprovedTextBinding> {
  const path = process.env.AI_MODEL_CONFIG_FILE;
  const inline = process.env.AI_MODEL_CONFIG_JSON;
  if (!profile || !approvedDigest || !/^[0-9a-f]{64}$/.test(approvedDigest) || (!path && !inline)) {
    v2ServiceUnavailable();
  }

  try {
    const { bytes, router } = path
      ? await readModelConfigFile(path)
      : parseModelConfigBytes(Buffer.from(inline ?? '', 'utf8'));
    // 对配置原始字节求 SHA-256 并与部署审批摘要比对，防止文件被热篡改。
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== approvedDigest) v2ServiceUnavailable();
    const selection = router.selectTextProfile(profile);
    const credential = selection.apiKeyEnv === null ? undefined : process.env[selection.apiKeyEnv];
    // 声明了 apiKeyEnv 时必须存在且仅包含可放入 HTTP Header 的可见 ASCII 字符。
    if (selection.apiKeyEnv !== null && (!credential || !/^[\x21-\x7e]+$/.test(credential))) v2ServiceUnavailable();
    return { digest, selection, credential };
  } catch {
    v2ServiceUnavailable();
  }
}

/** 读取 B23 翻译专用环境变量对应的审批文本模型绑定，并附带绑定代次标签用于缓存隔离。 */
export async function approvedTranslationBinding() {
  const binding = await approvedTextBinding(process.env.NEKO_NUXT_B23_TRANSLATION_PROFILE,
    process.env.NEKO_NUXT_B23_TRANSLATION_CONFIG_SHA256);
  return { ...binding, generation: process.env.NEKO_B23_TRANSLATION_MODEL_BINDING_GENERATION };
}

/** 复核翻译绑定快照在推理期间未发生配置摘要、档位、凭据或代次变化，否则阻断返回。 */
export async function recheckTranslationBinding(selected: Awaited<ReturnType<typeof approvedTranslationBinding>>): Promise<void> {
  const current = await approvedTranslationBinding();
  if (current.digest !== selected.digest || current.selection.profileId !== selected.selection.profileId ||
      current.credential !== selected.credential || current.generation !== selected.generation) v2ServiceUnavailable();
}
