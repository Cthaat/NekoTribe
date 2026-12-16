/**
 * 用户个人 AI 提供方参数校验与 AES-256-GCM 密文封存/解封模块：
 * 校验预设、模型名、API Key 与 Base URL，并把用户 ID、预设类型与端点 URL 作为 AAD 绑定到密文，
 * 防止个人 API 密钥被跨账号、跨预设或跨目标 URL 替换重放。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import policy from '../../../specifications/requirements/ai-user-provider.json' with { type:'json' };

/** 个人 AI 提供方预设枚举：平台默认上游或部署方提供的自定义上游。 */
export type UserProviderPreset = 'default' | 'provided';
/** 校验预设标识是否合法。 */
export const validUserProviderPreset = (value: unknown): value is UserProviderPreset => value === 'default' || value === 'provided';
/** 校验模型名称格式（1~128 位字母数字开头，允许 `._:/-`）。 */
export const validUserProviderModel = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
/** 校验个人 API Key 仅含可见 ASCII 字符且不超过策略最大字节数。 */
export const validUserProviderKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= policy.max_key_bytes && /^[\x21-\x7e]+$/.test(value);

/** 绑定到 AES-GCM AAD 的上下文三元组，任一字段改变都会导致原有密文无法解封。 */
export interface UserProviderBinding {
  ownerId: number;
  preset: UserProviderPreset;
  baseUrl: string;
}

/**
 * 解析部署环境变量 `AI_USER_PROVIDER_SECRET_B64` 中的 32 字节主密钥。
 * 强制验证长度为 44 且 Base64 往返完全一致，杜绝非规范填充或截断密钥。
 */
export function deploymentProviderKey() {
  const input = process.env.AI_USER_PROVIDER_SECRET_B64?.trim();
  if (!input || input.length !== 44) return null;
  const bytes = Buffer.from(input,'base64');
  return bytes.length === policy.key_bytes && bytes.toString('base64') === input ? bytes : null;
}

/**
 * 归一化并校验外部模型提供方 Base URL：剥离尾部斜杠，限定 HTTP(S) 协议和可见 ASCII，
 * 禁止携带用户信息（`@`）、查询参数、锚点或反斜杠以防 SSRF / 路径混淆。
 */
export function normalizeProviderBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(normalized) || !/^[\x21-\x7e]+$/.test(normalized) ||
      /[?#\\]/.test(normalized) || normalized.length > policy.max_base_url_length) return null;
  const authority = normalized.slice(normalized.indexOf('://') + 3).split('/')[0];
  if (!authority || authority.includes('@')) return null;
  try {
    const url = new URL(normalized);
    return url.hostname ? normalized : null;
  } catch { return null; }
}

/** 返回当前部署可用的预设列表；仅当 `AI_USER_PROVIDER_URL` 合法时开放 `provided` 选项。 */
export function userProviderPresets(): Array<{id:UserProviderPreset;base_url:string}> {
  const configured = normalizeProviderBaseUrl(process.env.AI_USER_PROVIDER_URL);
  return [
    {id:'default',base_url:policy.default_base_url},
    ...(configured ? [{id:'provided' as const,base_url:configured}] : []),
  ];
}

/** 构造 AES-256-GCM 附加认证数据（AAD），把密文强绑定到版本、用户、预设与端点地址。 */
function associatedData(binding: UserProviderBinding) {
  return Buffer.from([policy.aad_version,binding.ownerId,binding.preset,binding.baseUrl].join('\n'),'utf8');
}

/**
 * 使用部署主密钥和绑定 AAD 对个人 API Key 进行 AES-256-GCM 加密。
 * 输出格式为 `base64url(nonce || ciphertext || authTag)`。
 */
export function sealUserProviderKey(master: Buffer, binding: UserProviderBinding, credential: string) {
  if (!validUserProviderKey(credential)) throw new Error('INVALID_PROVIDER_KEY');
  const nonce = randomBytes(policy.nonce_bytes);
  const cipher = createCipheriv('aes-256-gcm',master,nonce,{authTagLength:policy.tag_bytes});
  cipher.setAAD(associatedData(binding));
  return Buffer.concat([nonce,cipher.update(credential,'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64url');
}

/**
 * 解封并验证个人 API Key 密文。
 * 校验密文格式、规范 Base64URL 编码、载荷边界以及 GCM 认证标签与 AAD；失败返回 null。
 */
export function openUserProviderKey(master: Buffer, binding: UserProviderBinding, box: string) {
  if (!/^[A-Za-z0-9_-]{39,720}$/.test(box)) return null;
  const bytes = Buffer.from(box,'base64url');
  const overhead = policy.nonce_bytes + policy.tag_bytes;
  // 校验 Base64URL 往返无非规范比特，且去除 nonce 与 tag 后明文长度落在合法范围内。
  if (bytes.toString('base64url') !== box || bytes.length <= overhead || bytes.length > overhead + policy.max_key_bytes) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm',master,bytes.subarray(0,policy.nonce_bytes),{authTagLength:policy.tag_bytes});
    decipher.setAAD(associatedData(binding));
    decipher.setAuthTag(bytes.subarray(-policy.tag_bytes));
    const token = Buffer.concat([decipher.update(bytes.subarray(policy.nonce_bytes,-policy.tag_bytes)),decipher.final()]).toString('utf8');
    return validUserProviderKey(token) ? token : null;
  } catch { return null; }
}
