/**
 * 文本翻译请求体解析与输入校验模块：
 * 有界读取 JSON 负载、严格校验白名单语言标签与原文 UTF-8 字节上限，并防御未知字段及 JSON 重复键。
 */
import type { Readable } from 'node:stream';
import { readBoundedBody } from '../../utils/bounded-body';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';

/** 翻译能力支持的规范化语言标签白名单（BCP-47 子集）。 */
const tags = ['ar', 'de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'ru', 'zh-Hans', 'zh-Hant'] as const;
type LanguageTag = typeof tags[number];

/** 经校验并归一化后的翻译输入参数；未指定源语言时为 `'auto'`。 */
export interface TranslationInput {
  text: string;
  source: LanguageTag | 'auto';
  target: LanguageTag;
}

/** 校验并大小写不敏感地归一化语言标签，返回白名单中的规范写法。 */
function language(value: unknown): LanguageTag | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z]+(?:-[A-Za-z]+)?$/.test(value)) return;
  return tags.find(tag => tag.toLowerCase() === value.toLowerCase());
}

/** 判断值是否为合法 UTF-16、包含非空白字符且 UTF-8 字节长度不超过 `maxBytes` 的文本。 */
export function boundedTranslationText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && /[^\p{White_Space}]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= maxBytes;
}

/**
 * 从可读请求流中读取并校验翻译请求体。
 * 原始流上限设为 53248 字节以容纳 8 KiB 原文在最坏 `\uXXXX` JSON 转义下的体积；
 * 仅允许 `text`、`source_language`（可选）与 `target_language` 三个字段且禁止重复键。
 */
export async function readTranslationInput(request: Readable): Promise<TranslationInput> {
  const bytes = await readBoundedBody(request, 53248);
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const body: unknown = JSON.parse(raw);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid translation input');

  const keys = Object.keys(body);
  // 拒绝白名单之外的字段，并用成员计数校验拦截原始 JSON 文本中的重复键覆盖。
  if (keys.some(key => !['text', 'source_language', 'target_language'].includes(key)) ||
      hasTooManyAiBodyMembers(raw, keys.length)) throw new Error('Invalid translation input');

  const { text, source_language, target_language } = body as Record<string, unknown>;
  // 显式传入 source_language 时必须合法匹配白名单，省略时默认自动检测语言。
  const source = Object.hasOwn(body, 'source_language') ? language(source_language) : 'auto';
  const target = language(target_language);
  if (!boundedTranslationText(text, 8192) || !source || !target) throw new Error('Invalid translation input');
  return { text, source, target };
}
