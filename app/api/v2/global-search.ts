import { z } from 'zod';
import { apiFetch } from '@/composables/useApi';

export const searchKinds = ['posts', 'users', 'groups', 'tags'] as const;
export type SearchKind = typeof searchKinds[number];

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
  meta: z.object({ limit: z.literal(pageSize), next_cursor: z.string().min(1).refine(value => value.length <= 2048).nullable() })
});

export type SearchHit = z.infer<typeof hit>;
export type SearchResults = Awaited<ReturnType<typeof getSearchResults>>;

export function normalizeSearchTerm(value: string): string | null {
  const term = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC');
  const length = Array.from(term).length;
  return length >= 1 && length <= 100 && !/[\uD800-\uDFFF]/u.test(term) ? term : null;
}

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

export function searchHitPath(kind: SearchKind, id: string): string | null {
  if (kind === 'tags') return '/tweet/search/' + encodeURIComponent('#' + id);
  // Group pages require a slug. The hit only carries the canonical group ID.
  if (kind === 'groups' || !/^[1-9]\d*$/.test(id)) return null;
  // Existing detail pages parse numeric route parameters as JavaScript numbers.
  if (!Number.isSafeInteger(Number(id))) return null;
  return kind === 'posts' ? '/tweet/' + id : '/user/' + id + '/profile';
}

export async function resolveGroupSearchPath(id: string): Promise<string | null> {
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  try {
    const res = await apiFetch<{ data?: { slug?: string } }>(`/api/v2/groups/${id}`, {
      method: 'GET',
      cache: 'no-store'
    });
    const slug = res?.data?.slug?.trim();
    return slug ? `/groups/${encodeURIComponent(slug)}` : null;
  } catch {
    return null;
  }
}

export interface SearchHistoryEntry {
  query: string;
  updated_at: string;
}

export interface SearchSuggestionItem {
  text: string;
  highlights: Array<{ start: number; end: number }>;
}

export interface TrendingSearchItem {
  term: string;
  count: number;
}

export async function getSearchHistory(
  limit = 6,
  signal?: AbortSignal
): Promise<SearchHistoryEntry[]> {
  try {
    const res = await apiFetch<{ data?: unknown }>('/api/v2/users/me/search-history', {
      method: 'GET',
      query: { limit },
      signal,
      cache: 'no-store'
    });
    const rows = Array.isArray(res?.data) ? res.data : [];
    return rows
      .filter(
        (item): item is SearchHistoryEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as SearchHistoryEntry).query === 'string' &&
          (item as SearchHistoryEntry).query.trim().length > 0
      )
      .slice(0, limit);
  } catch {
    return [];
  }
}

export async function deleteSearchHistory(
  selection: { q: string } | { clear: true }
): Promise<boolean> {
  try {
    await apiFetch('/api/v2/users/me/search-history', {
      method: 'DELETE',
      query: 'clear' in selection ? { clear: 'true' } : { q: selection.q },
      cache: 'no-store'
    });
    return true;
  } catch {
    return false;
  }
}

export async function getSearchSuggestions(
  value: string,
  limit = 6,
  signal?: AbortSignal
): Promise<SearchSuggestionItem[]> {
  const q = normalizeSearchTerm(value);
  if (!q) return [];
  try {
    const res = await apiFetch<{ data?: unknown }>('/api/v2/search/suggestions', {
      method: 'GET',
      query: { q, limit },
      signal,
      cache: 'no-store'
    });
    const rows = Array.isArray(res?.data) ? res.data : [];
    return rows
      .filter(
        (item): item is SearchSuggestionItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as SearchSuggestionItem).text === 'string'
      )
      .slice(0, limit);
  } catch {
    return [];
  }
}

export async function getTrendingSearches(
  window: '24h' | '7d' = '24h',
  limit = 6,
  signal?: AbortSignal
): Promise<TrendingSearchItem[]> {
  try {
    const res = await apiFetch<{ data?: unknown }>('/api/v2/search/trending', {
      method: 'GET',
      query: { window, limit },
      signal,
      cache: 'no-store'
    });
    const rows = Array.isArray(res?.data) ? res.data : [];
    return rows
      .filter(
        (item): item is TrendingSearchItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as TrendingSearchItem).term === 'string' &&
          Number.isFinite(Number((item as TrendingSearchItem).count))
      )
      .slice(0, limit);
  } catch {
    return [];
  }
}
