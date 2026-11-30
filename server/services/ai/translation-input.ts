import type { Readable } from 'node:stream';
import { readBoundedBody } from '../../utils/bounded-body';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';

const tags = ['ar', 'de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'ru', 'zh-Hans', 'zh-Hant'] as const;
type LanguageTag = typeof tags[number];

export interface TranslationInput {
  text: string;
  source: LanguageTag | 'auto';
  target: LanguageTag;
}

function language(value: unknown): LanguageTag | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z]+(?:-[A-Za-z]+)?$/.test(value)) return;
  return tags.find(tag => tag.toLowerCase() === value.toLowerCase());
}

export function boundedTranslationText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && /[^\p{White_Space}]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= maxBytes;
}

export async function readTranslationInput(request: Readable): Promise<TranslationInput> {
  const bytes = await readBoundedBody(request, 53248);
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const body: unknown = JSON.parse(raw);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid translation input');

  const keys = Object.keys(body);
  if (keys.some(key => !['text', 'source_language', 'target_language'].includes(key)) ||
      hasTooManyAiBodyMembers(raw, keys.length)) throw new Error('Invalid translation input');

  const { text, source_language, target_language } = body as Record<string, unknown>;
  const source = Object.hasOwn(body, 'source_language') ? language(source_language) : 'auto';
  const target = language(target_language);
  if (!boundedTranslationText(text, 8192) || !source || !target) throw new Error('Invalid translation input');
  return { text, source, target };
}
