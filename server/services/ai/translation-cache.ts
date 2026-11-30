import { createHmac } from 'node:crypto';
import type Redis from 'ioredis';
import { boundedTranslationText, type TranslationInput } from './translation-input';

const keyPrefix = 'neko:ai:translate:v1:';
const ttlSeconds = 120;
const version = 1;
const maxCachedBytes = 6 * 16384 + 32;
const translationTemplateVersion = '1';
export const translationOutputBytes = 16384;

export interface TranslationCacheIdentity {
  keyGeneration: string;
  deployment: string;
  accountId: number;
  configurationRevision: number;
  bindingGeneration: string;
}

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

export async function readTranslationCache(redis: Pick<Redis, 'getrangeBuffer'>, key: string): Promise<string | null> {
  try {
    const raw = await redis.getrangeBuffer(key, 0, maxCachedBytes);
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

export async function writeTranslationCache(redis: Pick<Redis, 'set'>, key: string, text: string): Promise<void> {
  try {
    await redis.set(key, JSON.stringify({ version, text }), 'EX', ttlSeconds, 'NX');
  } catch {
    // A cache outage must not suppress a successfully verified response.
  }
}
