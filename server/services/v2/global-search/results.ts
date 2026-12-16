// 全局搜索结果排序、流式 Top-K 分页、高亮区间计算与联想建议去重模块。
// 上游接收 sources.ts 产出的可见资源流（AsyncIterable<Source>），在单趟遍历中完成全量计数、
// 键集游标切片、代表公开命中提取（用于热搜归因）以及基于 Unicode 码点偏移的高亮区间计算。

import { binary, compareSearch, fold } from './protocol';
import type { Kind, SearchKey } from './protocol';

/** 数据源流中的单条候选记录；`anonymous` 标识该记录是否对匿名用户公开可见。 */
export interface Source { kind: Kind; id: string; labels: string[]; anonymous: boolean }
/** 高亮区间（左闭右开 `[start, end)`，单位为 Unicode 标量值/码点而非 UTF-16 码元）。 */
interface Range { start: number; end: number }
/** 单个搜索命中项的输出结构。 */
interface Hit { id: string; label: string; highlights: Range[] }
/** 带有全序排序键与最优命中文本的内部候选项。 */
interface Ranked { key: SearchKey; label: string }

/**
 * 计算已折叠词条 `term` 在 `label` 中的所有非重叠匹配高亮区间。
 * 统一换算为 Unicode 码点偏移，保证含 Emoji 等增补平面字符时 Web 与 Flutter 端高亮定位一致。
 */
export function highlights(label: string, term: string): Range[] {
  const text = fold(label);
  const ranges: Range[] = [];
  const width = Array.from(term).length;
  let offset = 0;
  let scalar = 0;
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, offset)) {
    // 将本次命中前的 UTF-16 片段换算为码点增量并累计到标量游标
    scalar += Array.from(text.slice(offset, at)).length;
    ranges.push({ start: scalar, end: scalar + width });
    scalar += width;
    offset = at + term.length;
  }
  return ranges;
}

/**
 * 在同一资源的多个候选标签（例如用户的 username 与 display_name）中选择最高优先级匹配：
 * rank 0 = 精确相等，rank 1 = 前缀匹配，rank 2 = 中间子串匹配；同级保留先出现的标签。
 */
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

/**
 * 维护最多 `size` 条按 `compare` 升序排列的最小元素集合（有界插入排序），
 * 用于在流式扫描大量数据源时将内存占用限制在 `O(limit)`。
 */
function keepFirst<T>(list: T[], item: T, size: number, compare: (a: T, b: T) => number) {
  const at = list.findIndex(other => compare(item, other) < 0);
  if (at < 0 && list.length >= size) return;
  list.splice(at < 0 ? list.length : at, 0, item);
  if (list.length > size) list.pop();
}

/**
 * 流式收集全局搜索命中：
 * - 统计各分类（posts/users/groups/tags）的完整命中总数 `counts`；
 * - 记录排序最前的匿名公开命中 `firstPublic`（供热搜归因验证）；
 * - 筛选严格位于游标 `after` 之后的前 `limit + 1` 条记录以判断是否存在下一页，
 *   最终按分类分组并附带高亮区间返回。
 */
export async function collectHits(sources: AsyncIterable<Source>, term: string, limit: number, after?: SearchKey) {
  const counts = { posts: 0, users: 0, groups: 0, tags: 0 };
  const sections: Record<Kind, Hit[]> = { posts: [], users: [], groups: [], tags: [] };
  const page: Ranked[] = [];
  let firstPublic: SearchKey | undefined;
  for await (const source of sources) {
    const hit = best(source, term);
    if (!hit) continue;
    counts[source.kind]++;
    // 追踪全局最小键的匿名可见资源作为热搜归因锚点，杜绝私密内容推高热搜
    if (source.anonymous && (!firstPublic || compareSearch(hit.key, firstPublic) < 0)) firstPublic = hit.key;
    // 多保留 1 条（limit + 1）用于探测 hasMore 与生成下一页游标
    if (!after || compareSearch(hit.key, after) > 0)
      keepFirst(page, hit, limit + 1, (a, b) => compareSearch(a.key, b.key));
  }
  const more = page.length > limit;
  if (more) page.pop();
  for (const { key: [kind, , id], label } of page) sections[kind].push({ id, label, highlights: highlights(label, term) });
  return { sections, counts, firstPublic, next: more ? page[page.length - 1]?.key : undefined };
}

/**
 * 流式收集前缀匹配的搜索联想建议。
 * 按折叠键 `fold(text)` 去重；当多个文本折叠后相同，确定性保留 UTF-8 字节序更小的原始大小写展示文案。
 */
export async function collectSuggestions(sources: AsyncIterable<Source>, term: string, limit: number) {
  const page: { key: string; text: string }[] = [];
  for await (const source of sources) for (const text of source.labels) {
    const key = fold(text);
    if (!key.startsWith(term)) continue;
    const existing = page.find(item => item.key === key);
    if (existing) {
      // 同一折叠词出现不同大小写变体时，取字节序较小者确保跨请求结果稳定
      if (binary(text, existing.text) < 0) existing.text = text;
    } else {
      keepFirst(page, { key, text }, limit, (a, b) => binary(a.key, b.key));
    }
  }
  return page.map(({ text }) => ({ text, highlights: highlights(text, term) }));
}
