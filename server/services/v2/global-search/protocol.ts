import { createHmac, timingSafeEqual } from 'node:crypto';

export const kinds = ['posts', 'users', 'groups', 'tags'] as const;
export type Kind = typeof kinds[number];
export type Filter = Kind | 'all';
export type SearchKey = [Kind, number, string];
export type HistoryKey = [string, string];
export type Binding = [resource: 'history' | 'search', viewer: string, term: string, type: Filter, limit: number];

export class InvalidSearchInput extends Error {}
function invalid(): never { throw new InvalidSearchInput('Invalid search parameters'); }

export function fold(text: string): string {
  return text.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

export function displayTerm(text: string): string {
  const value = text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC');
  const size = Array.from(value).length;
  if (!size || size > 100 || /[\uD800-\uDFFF]/u.test(value)) invalid();
  return value;
}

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

export function pageLimit(params: Map<string, string>): number {
  const raw = params.get('limit') ?? '20';
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 50) invalid();
  return Number(raw);
}

export function isKind(value: unknown): value is Kind {
  return kinds.some(type => type === value);
}

export function searchType(value = 'all'): Filter {
  if (value === 'all' || isKind(value)) return value;
  return invalid();
}

export function loadCursorKey(raw: string | undefined): Buffer {
  if (raw && /^[A-Za-z0-9_-]{43}$/.test(raw)) {
    const key = Buffer.from(raw, 'base64url');
    if (key.length === 32 && key.toString('base64url') === raw) return key;
  }
  throw new Error('Global search requires SEARCH_CURSOR_KEY_B64URL (32 bytes, canonical base64url)');
}

export function validId(type: Kind, id: unknown): id is string {
  return typeof id === 'string' && (type === 'tags'
    ? id.length > 0 && !id.startsWith('#') && id.normalize('NFC') === id && !/[\uD800-\uDFFF]/u.test(id)
    : /^[1-9]\d*$/.test(id));
}

function validTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.slice(0,23) + 'Z';
}

export function encodeCursor(key: Buffer, binding: Binding, position: SearchKey | HistoryKey): string {
  const body = Buffer.from(JSON.stringify([1, ...binding, position])).toString('base64url');
  return body + '.' + createHmac('sha256', key).update(body, 'ascii').digest('base64url');
}

function decodePosition(key: Buffer, token: string, binding: Binding): unknown[] {
  if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) invalid();
  const [body, mac] = token.split('.') as [string, string];
  const expected = createHmac('sha256', key).update(body, 'ascii').digest('base64url');
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) invalid();
  const bytes = Buffer.from(body, 'base64url');
  if (bytes.toString('base64url') !== body) invalid();
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return invalid(); }
  if (!Array.isArray(value) || value.length !== 7 || value[0] !== 1 ||
      !binding.every((part, i) => part === value[i + 1]) || !Array.isArray(value[6])) invalid();
  return value[6];
}

export function searchPosition(key: Buffer, token: string, binding: Binding): SearchKey {
  const parts = decodePosition(key, token, binding);
  const [kind, rank, id] = parts;
  if (parts.length !== 3 || !isKind(kind) || !validId(kind, id) ||
      (binding[3] !== 'all' && binding[3] !== kind) ||
      (rank !== 0 && rank !== 1 && rank !== 2)) invalid();
  return [kind, rank, id];
}

export function historyPosition(key: Buffer, token: string, binding: Binding): HistoryKey {
  const parts = decodePosition(key, token, binding);
  const [time, term] = parts;
  if (parts.length !== 2 || !validTime(time) || typeof term !== 'string' || fold(displayTerm(term)) !== term) invalid();
  return [time, term];
}

export function binary(a: string, b: string): number { return Buffer.compare(Buffer.from(a), Buffer.from(b)); }

export function compareSearch(a: SearchKey, b: SearchKey): number {
  return kinds.indexOf(a[0]) - kinds.indexOf(b[0]) || a[1] - b[1] ||
    (a[0] === 'tags' ? binary(a[2], b[2]) : a[2].length - b[2].length || binary(a[2], b[2]));
}
