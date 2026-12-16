/**
 * 文本翻译结果 Redis 短时缓存服务：
 * 通过带长度前缀的 HMAC-SHA256 构造按账号、部署环境、密钥代次和模型版本隔离的缓存键，
 * 并采用有界 `GETRANGE` 读取与容错 `SET EX NX` 写入保证主链路安全稳定。
 */
import { createHmac } from 'node:crypto';
import type Redis from 'ioredis';
import { boundedTranslationText, type TranslationInput } from './translation-input';

/** Redis 缓存键命名空间前缀。 */
const keyPrefix = 'neko:ai:translate:v1:';
/** 缓存条目生存时间（秒）。 */
const ttlSeconds = 120;
/** 缓存值 JSON 结构协议版本号。 */
const version = 1;
/** 读取缓存值的最大字节阈值（按 16 KiB 译文极端 JSON `\uXXXX` 转义 6 倍膨胀外加包壳留余）。 */
const maxCachedBytes = 6 * 16384 + 32;
/** 翻译提示模板版本号：模板变更时可令旧缓存自然失效。 */
const translationTemplateVersion = '1';
/** 译文允许的最大 UTF-8 字节数（16 KiB）。 */
export const translationOutputBytes = 16384;

/** 决定翻译缓存隔离边界的身份与配置元数据。 */
export interface TranslationCacheIdentity {
  keyGeneration: string;
  deployment: string;
  accountId: number;
  configurationRevision: number;
  bindingGeneration: string;
}

/**
 * 计算单次翻译请求的 HMAC-SHA256 缓存键。
 * 所有隔离字段与输入文本均采用 4 字节大端无符号长度前缀编码，防止字段边界拼接碰撞，
 * 同时避免在 Redis 键空间中暴露用户原文明文。
 */
export function translationCacheKey(secret: Buffer, input: TranslationInput, identity: TranslationCacheIdentity): string {
  const fields = [
    'neko-ai-translation-v1',
    identity.keyGeneration,
    identity.deployment,
    String(identity.accountId),
    input.text,
    input.source,
    input.target,
    translationTemplateVersion,
    String(identity.configurationRevision),
    identity.bindingGeneration
  ];
  const hmac = createHmac('sha256', secret);
  for (const value of fields) {
    const bytes = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hmac.update(length).update(bytes);
  }
  return keyPrefix + hmac.digest('hex');
}

/**
 * 校验翻译缓存所需的全部环境变量（32 字节十六进制密钥、密钥代次、部署标签及模型绑定代次）并生成缓存键。
 * 任一配置缺失或格式非法时返回 `null`，调用方据此优雅跳过缓存直接走模型推理。
 */
export function configuredTranslationCacheKey(
  input: TranslationInput, accountId: number, configurationRevision: number, bindingGeneration: string | undefined
): string | null {
  const rawKey = process.env.NEKO_B23_TRANSLATION_CACHE_KEY_HEX;
  const keyGeneration = process.env.NEKO_B23_TRANSLATION_CACHE_KEY_GENERATION;
  const deployment = process.env.NEKO_B23_TRANSLATION_DEPLOYMENT;
  const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  if (!rawKey || !/^[0-9a-fA-F]{64}$/.test(rawKey) || !keyGeneration || !/^[1-9][0-9]{0,14}$/.test(keyGeneration) ||
      !deployment || !label.test(deployment) || !bindingGeneration || !label.test(bindingGeneration)) return null;
  return translationCacheKey(Buffer.from(rawKey, 'hex'), input, { keyGeneration, deployment, accountId,
    configurationRevision, bindingGeneration });
}

/**
 * 从 Redis 有界读取并严格校验缓存译文。
 * 通过 `getrangeBuffer(key, 0, maxCachedBytes)` 最多拉取 `maxCachedBytes + 1` 字节，
 * 若数据超限、格式损坏、版本不匹配或译文超出长度约束，一律按未命中返回 `null`。
 */
export async function readTranslationCache(redis: Pick<Redis, 'getrangeBuffer'>, key: string): Promise<string | null> {
  try {
    const raw = await redis.getrangeBuffer(key, 0, maxCachedBytes);
    // 长度超过 `maxCachedBytes` 说明原值超过上限（被截断），拒绝解析。
    if (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > maxCachedBytes) return null;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw));
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
        !('version' in value) || value.version !== version || !('text' in value) ||
        !boundedTranslationText(value.text, translationOutputBytes)) return null;
    return value.text;
  } catch {
    return null;
  }
}

/** 以 `EX + NX` 条件写入翻译缓存，不覆盖已存在条目且静默忽略 Redis 写入故障。 */
export async function writeTranslationCache(redis: Pick<Redis, 'set'>, key: string, text: string): Promise<void> {
  try {
    await redis.set(key, JSON.stringify({ version, text }), 'EX', ttlSeconds, 'NX');
  } catch {
    // A cache outage must not suppress a successfully verified response.
  }
}
