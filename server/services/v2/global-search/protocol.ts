// 全局搜索协议与编解码规范模块。
// 职责：定义搜索类别枚举与全序比较规则、ASCII 大小写折叠与 NFC 文本归一化、严格查询参数解析，
// 以及带上下文绑定与 HMAC-SHA256 防篡改签名的分页游标编码/解码（供搜索结果与搜索历史复用）。

import { createHmac, timingSafeEqual } from 'node:crypto';

/** 支持的搜索资源类型，数组顺序同时决定综合搜索结果的跨类型排序优先级。 */
export const kinds = ['posts', 'users', 'groups', 'tags'] as const;
/** 单个搜索资源类型。 */
export type Kind = typeof kinds[number];
/** 接口 `type` 参数允许值：单一类型或全量 `'all'`。 */
export type Filter = Kind | 'all';
/** 搜索结果键集游标定位键：`[资源类型, 匹配等级(0精确/1前缀/2子串), 资源ID]`。 */
export type SearchKey = [Kind, number, string];
/** 搜索历史键集游标定位键：`[UTC微秒时间戳, 归一化搜索词]`。 */
export type HistoryKey = [string, string];
/** 游标上下文绑定五元组，用于确保游标不能跨接口、跨用户、跨词条或跨分页大小复用。 */
export type Binding = [resource: 'history' | 'search', viewer: string, term: string, type: Filter, limit: number];

/** 搜索入参或游标不合法时抛出的领域异常，由 `searchEntry` 统一映射为 HTTP 400。 */
export class InvalidSearchInput extends Error {}
/** 统一抛出 `InvalidSearchInput` 辅助函数。 */
function invalid(): never { throw new InvalidSearchInput('Invalid search parameters'); }

/**
 * 仅对 ASCII 大写字母做小写折叠（A-Z -> a-z）。
 * 与 Oracle 侧 `TRANSLATE(..., 'A..Z', 'a..z')` 保持严格等价，避免区域性 Unicode 大小写折叠导致 SQL 与 JS 结果不一致。
 */
export function fold(text: string): string {
  return text.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

/**
 * 规范化用户输入的搜索展示词：去除首尾 Unicode 空白、做 NFC 正规化，
 * 并校验 Unicode 码点长度位于 1~100 且不包含孤立 UTF-16 代理项。
 */
export function displayTerm(text: string): string {
  const value = text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC');
  const size = Array.from(value).length;
  if (!size || size > 100 || /[\uD800-\uDFFF]/u.test(value)) invalid();
  return value;
}

/**
 * 严格解析 URL 查询字符串：仅允许白名单内参数、必须为非空 `key=value` 形式、禁止重复键与非法百分号编码。
 */
export function readParams(url: string, allowed: readonly string[]) {
  const question = url.indexOf('?');
  const params = new Map<string, string>();
  if (question < 0 || url.length === question + 1) return params;
  for (const item of url.slice(question + 1).split('&')) {
    const equal = item.indexOf('=');
    if (equal < 1) invalid();
    const decode = (part: string) => {
      try { return decodeURIComponent(part.replace(/\+/g, ' ')); }
      catch { return invalid(); }
    };
    const name = decode(item.slice(0, equal));
    const value = decode(item.slice(equal + 1));
    if (!allowed.includes(name) || params.has(name) || !value) invalid();
    params.set(name, value);
  }
  return params;
}

/** 解析并校验分页大小 `limit`（默认 20，允许正整数范围 1~50）。 */
export function pageLimit(params: Map<string, string>): number {
  const raw = params.get('limit') ?? '20';
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 50) invalid();
  return Number(raw);
}

/** 类型守卫：判断值是否为受支持的 `Kind`。 */
export function isKind(value: unknown): value is Kind {
  return kinds.some(type => type === value);
}

/** 解析并校验搜索分类筛选参数 `type`（默认为 `'all'`）。 */
export function searchType(value = 'all'): Filter {
  if (value === 'all' || isKind(value)) return value;
  return invalid();
}

/**
 * 加载并校验全局搜索游标 HMAC 密钥（必须为 32 字节的规范化 43 字符 base64url 字符串）。
 */
export function loadCursorKey(raw: string | undefined): Buffer {
  if (raw && /^[A-Za-z0-9_-]{43}$/.test(raw)) {
    const key = Buffer.from(raw, 'base64url');
    if (key.length === 32 && key.toString('base64url') === raw) return key;
  }
  throw new Error('Global search requires SEARCH_CURSOR_KEY_B64URL (32 bytes, canonical base64url)');
}

/**
 * 校验各资源类型的规范 ID 格式：
 * - `tags`：非空、不带前导 `#`、已 NFC 正规化且无孤立代理项；
 * - 其余类型：无前导零的正整数字符串。
 */
export function validId(type: Kind, id: unknown): id is string {
  return typeof id === 'string' && (type === 'tags'
    ? id.length > 0 && !id.startsWith('#') && id.normalize('NFC') === id && !/[\uD800-\uDFFF]/u.test(id)
    : /^[1-9]\d*$/.test(id));
}

/**
 * 校验微秒精度 UTC ISO-8601 时间戳，并通过 `Date` 往返转换拦截非法日历日期（如 2 月 30 日）。
 */
function validTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.slice(0,23) + 'Z';
}

/**
 * 生成带 HMAC-SHA256 签名的分页游标：`<base64url([1, ...binding, position])>.<base64url(mac)>`。
 */
export function encodeCursor(key: Buffer, binding: Binding, position: SearchKey | HistoryKey): string {
  const body = Buffer.from(JSON.stringify([1, ...binding, position])).toString('base64url');
  return body + '.' + createHmac('sha256', key).update(body, 'ascii').digest('base64url');
}

/**
 * 校验游标签名、规范化 base64url 编码、严格 UTF-8 JSON 格式、协议版本号（1）及绑定五元组，
 * 校验全部通过后返回游标末尾的位置数组。
 */
function decodePosition(key: Buffer, token: string, binding: Binding): unknown[] {
  if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) invalid();
  const [body, mac] = token.split('.') as [string, string];
  const expected = createHmac('sha256', key).update(body, 'ascii').digest('base64url');
  // 使用常量时间比较防止签名时序侧信道探测
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) invalid();
  const bytes = Buffer.from(body, 'base64url');
  // 拒绝非规范 base64url 编码变体，确保游标表示唯一
  if (bytes.toString('base64url') !== body) invalid();
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return invalid(); }
  if (!Array.isArray(value) || value.length !== 7 || value[0] !== 1 ||
      !binding.every((part, i) => part === value[i + 1]) || !Array.isArray(value[6])) invalid();
  return value[6];
}

/** 解码并校验全局搜索游标定位键（校验资源类型与绑定筛选兼容、匹配等级为 0/1/2 且 ID 合法）。 */
export function searchPosition(key: Buffer, token: string, binding: Binding): SearchKey {
  const parts = decodePosition(key, token, binding);
  const [kind, rank, id] = parts;
  if (parts.length !== 3 || !isKind(kind) || !validId(kind, id) ||
      (binding[3] !== 'all' && binding[3] !== kind) ||
      (rank !== 0 && rank !== 1 && rank !== 2)) invalid();
  return [kind, rank, id];
}

/** 解码并校验搜索历史游标定位键（校验时间戳有效且词条已处于规范折叠态）。 */
export function historyPosition(key: Buffer, token: string, binding: Binding): HistoryKey {
  const parts = decodePosition(key, token, binding);
  const [time, term] = parts;
  if (parts.length !== 2 || !validTime(time) || typeof term !== 'string' || fold(displayTerm(term)) !== term) invalid();
  return [time, term];
}

/** 按 UTF-8 原始字节序比较两个字符串，与 Oracle `UTL_I18N.STRING_TO_RAW(..., 'AL32UTF8')` 排序保持一致。 */
export function binary(a: string, b: string): number { return Buffer.compare(Buffer.from(a), Buffer.from(b)); }

/**
 * 搜索结果全序比较器：
 * 1. 先按 `kinds` 顺序（posts -> users -> groups -> tags）；
 * 2. 再按匹配等级升序（0 精确 -> 1 前缀 -> 2 子串）；
 * 3. 最后按 ID 升序（标签按 UTF-8 字节序；数值 ID 按位长再按字典序，等价于任意精度无符号整数序）。
 */
export function compareSearch(a: SearchKey, b: SearchKey): number {
  return kinds.indexOf(a[0]) - kinds.indexOf(b[0]) || a[1] - b[1] ||
    (a[0] === 'tags' ? binary(a[2], b[2]) : a[2].length - b[2].length || binary(a[2], b[2]));
}
