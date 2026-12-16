// B1.1 全局聚合搜索客户端：通过 Zod 强校验 /api/v2/search 分组结果与游标推进，
// 并提供检索词 Unicode 归一化、按码点切分高亮片段及命中项路由解析工具。
import { z } from 'zod';
import { apiFetch } from '@/composables/useApi';

// 全局搜索支持的 4 类结果分区
export const searchKinds = ['posts', 'users', 'groups', 'tags'] as const;
export type SearchKind = typeof searchKinds[number];

// 单页固定返回 20 条，严格校验高亮偏移、分区命中数组、各分区计数与游标信封
const range = z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() });
const hit = z.object({ id: z.string().min(1), label: z.string(), highlights: z.array(range) });
const hits = z.array(hit);
const count = z.number().int().nonnegative();
const pageSize = 20;
const envelope = z.object({
  code: z.literal(200),
  message: z.string(),
  data: z.object({
    sections: z.object({ posts: hits, users: hits, groups: hits, tags: hits }),
    counts: z.object({ posts: count, users: count, groups: count, tags: count })
  }),
  meta: z.object({ limit: z.literal(pageSize), next_cursor: z.string().min(1).max(2048).nullable() })
});

export type SearchHit = z.infer<typeof hit>;
export type SearchResults = Awaited<ReturnType<typeof getSearchResults>>;

// 规范化搜索词：去除首尾 Unicode 空白并做 NFC 归一，限制 1~100 个码点且拒绝孤立 UTF-16 代理项
export function normalizeSearchTerm(value: string): string | null {
  const term = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC');
  const length = Array.from(term).length;
  return length >= 1 && length <= 100 && !/[\uD800-\uDFFF]/u.test(term) ? term : null;
}

// 发起全局搜索请求（禁用 HTTP 缓存以保证即时结果），校验响应 Schema 并防止服务端返回停滞游标导致死循环翻页
export async function getSearchResults(value: string, cursor: string | null, signal: AbortSignal) {
  const q = normalizeSearchTerm(value);
  if (!q) throw new Error('Invalid global search query');
  const response = await apiFetch<unknown>('/api/v2/search', {
    method: 'GET', query: { q, limit: pageSize, ...(cursor === null ? {} : { cursor }) },
    signal, cache: 'no-store'
  });
  const { data, meta } = envelope.parse(response);
  if (cursor !== null && meta.next_cursor === cursor) throw new Error('Search cursor did not advance');
  return { ...data, nextCursor: meta.next_cursor };
}

// 将命中标题按 Unicode 码点区间拆分为普通/高亮片段；若服务端返回重叠、倒序或越界区间则安全降级为整段无高亮
// Highlight offsets in B1.1 count Unicode scalars, including astral characters.
export function searchLabelParts({ label, highlights }: SearchHit) {
  const chars = Array.from(label);
  const parts: { text: string; matched: boolean }[] = [];
  let offset = 0;
  for (const { start, end } of highlights) {
    if (start < offset || end <= start || end > chars.length) return [{ text: label, matched: false }];
    if (start > offset) parts.push({ text: chars.slice(offset, start).join(''), matched: false });
    parts.push({ text: chars.slice(start, end).join(''), matched: true });
    offset = end;
  }
  if (offset < chars.length) parts.push({ text: chars.slice(offset).join(''), matched: false });
  return parts;
}

// 将全局搜索命中项映射为站内跳转路径（群组因路由依赖 slug 而命中项仅含数字 ID，故返回 null 交由上层异步解析）
export function searchHitPath(kind: SearchKind, id: string): string | null {
  if (kind === 'tags') return '/tweet/search/' + encodeURIComponent('#' + id);
  // Group pages require a slug. The hit only carries the canonical group ID.
  if (kind === 'groups' || !/^[1-9]\d*$/.test(id)) return null;
  // Existing detail pages parse numeric route parameters as JavaScript numbers.
  if (!Number.isSafeInteger(Number(id))) return null;
  return kind === 'posts' ? '/tweet/' + id : '/user/' + id + '/profile';
}
