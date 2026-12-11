import { binary, compareSearch, fold } from './protocol';
import type { Kind, SearchKey } from './protocol';

export interface Source { kind: Kind; id: string; labels: string[]; anonymous: boolean }
interface Range { start: number; end: number }
interface Hit { id: string; label: string; highlights: Range[] }
interface Ranked { key: SearchKey; label: string }

export function highlights(label: string, term: string): Range[] {
  const text = fold(label);
  const ranges: Range[] = [];
  const width = Array.from(term).length;
  let offset = 0;
  let scalar = 0;
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, offset)) {
    scalar += Array.from(text.slice(offset, at)).length;
    ranges.push({ start: scalar, end: scalar + width });
    scalar += width;
    offset = at + term.length;
  }
  return ranges;
}

function best(source: Source, term: string): Ranked | undefined {
  let found: Ranked | undefined;
  for (const label of source.labels) {
    const text = fold(label);
    const index = text.indexOf(term);
    if (index < 0) continue;
    const rank = text === term ? 0 : index === 0 ? 1 : 2;
    if (!found || rank < found.key[1]) found = { key: [source.kind, rank, source.id], label };
  }
  return found;
}

function keepFirst<T>(list: T[], item: T, size: number, compare: (a: T, b: T) => number) {
  const at = list.findIndex(other => compare(item, other) < 0);
  if (at < 0 && list.length >= size) return;
  list.splice(at < 0 ? list.length : at, 0, item);
  if (list.length > size) list.pop();
}

export async function collectHits(sources: AsyncIterable<Source>, term: string, limit: number, after?: SearchKey) {
  const counts = { posts: 0, users: 0, groups: 0, tags: 0 };
  const sections: Record<Kind, Hit[]> = { posts: [], users: [], groups: [], tags: [] };
  const page: Ranked[] = [];
  let firstPublic: SearchKey | undefined;
  for await (const source of sources) {
    const hit = best(source, term);
    if (!hit) continue;
    counts[source.kind]++;
    if (source.anonymous && (!firstPublic || compareSearch(hit.key, firstPublic) < 0)) firstPublic = hit.key;
    if (!after || compareSearch(hit.key, after) > 0)
      keepFirst(page, hit, limit + 1, (a, b) => compareSearch(a.key, b.key));
  }
  const more = page.length > limit;
  if (more) page.pop();
  for (const { key: [kind, , id], label } of page) sections[kind].push({ id, label, highlights: highlights(label, term) });
  return { sections, counts, firstPublic, next: more ? page[page.length - 1]?.key : undefined };
}

export async function collectSuggestions(sources: AsyncIterable<Source>, term: string, limit: number) {
  const page: { key: string; text: string }[] = [];
  for await (const source of sources) for (const text of source.labels) {
    const key = fold(text);
    if (!key.startsWith(term)) continue;
    const existing = page.find(item => item.key === key);
    if (existing) {
      if (binary(text, existing.text) < 0) existing.text = text;
    } else {
      keepFirst(page, { key, text }, limit, (a, b) => binary(a.key, b.key));
    }
  }
  return page.map(({ text }) => ({ text, highlights: highlights(text, term) }));
}
