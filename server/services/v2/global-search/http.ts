// 全局搜索 V2 HTTP 路由编排层。
// 职责：统一封装全局搜索、联想建议、热搜榜及搜索历史查询/删除五个接口的入口鉴权、错误归一化、
// Oracle 只读事务快照一致性，以及响应完成后的异步热搜埋点写入。
// 下游协同：protocol.ts（参数与游标）、sources.ts/results.ts（数据源与排序高亮）、history.ts、trending.ts。

import type { H3Event } from 'h3';
import { isError } from 'h3';
import { searchRequestKey } from '../../../utils/global-search-context';
import type { Connection } from 'oracledb';
import { v2Auth, v2BadRequest, v2NotFound, v2Ok, v2OptionalAuth, v2Throw } from '../../../utils/v2';
import type { V2RouteHandler } from '../../../utils/v2';
import { displayTerm, encodeCursor, fold, historyPosition, InvalidSearchInput, pageLimit,
  readParams, searchPosition, searchType } from './protocol';
import type { Binding, SearchKey } from './protocol';
import { collectHits, collectSuggestions } from './results';
import { visibleSources } from './sources';
import { deleteHistory, listHistory, recordHistory, requireHistory } from './history';
import { readTrends, writeTrend } from './trending';

/** 从原始请求 URL 严格解析白名单查询参数（禁止未知键、重复键与空值）。 */
function query(event: H3Event, allowed: string[]) {
  return readParams(event.node.req.url ?? '', allowed);
}

/** 读取全局搜索游标签名密钥；未配置或功能未启用时返回 404 隐藏接口。 */
function cursorKey(event: H3Event): Buffer {
  const key = searchRequestKey(event);
  if (!Buffer.isBuffer(key)) return v2NotFound();
  return key;
}

/**
 * 全局搜索路由高阶包装器：
 * 前置校验搜索密钥可用性，并将参数错误（`InvalidSearchInput`）映射为 400、
 * 透传预期状态码（400/401/403/503），其余未知异常收敛为 50301。
 */
export function searchEntry<T>(handler: V2RouteHandler<T>): V2RouteHandler<T> {
  return async (event, connection) => {
    cursorKey(event);
    try { return await handler(event, connection); }
    catch (error) {
      if (error instanceof InvalidSearchInput) return v2BadRequest('搜索参数无效');
      if (isError(error) && [400, 401, 403, 503].includes(error.statusCode)) throw error;
      return v2Throw(503, '搜索服务暂不可用', 50301);
    }
  };
}

/**
 * 在 Oracle 只读事务快照中执行多表读取（`SET TRANSACTION READ ONLY`），
 * 保证跨帖子/用户/群组/标签多源查询看到一致的时间点视图，结束后通过 rollback 释放只读事务。
 */
async function snapshot<T>(db: Connection, read: () => Promise<T>): Promise<T> {
  await db.execute('SET TRANSACTION READ ONLY');
  try { return await read(); }
  finally { await db.rollback(); }
}

/**
 * 在 HTTP 响应成功刷出（status 200 且触发 `finish`）后再异步写入 Redis 热搜记录，
 * 并通过 `event.waitUntil` 延长无服务器/请求生命周期，确保不阻塞响应也不持有 Oracle 连接。
 */
function afterSuccess(event: H3Event, term: string, source: SearchKey) {
  // finish fires after the connection wrapper and error handler have completed.
  // Do not capture an Oracle connection in the background task.
  const response = event.node.res;
  const pending = new Promise<void>(resolve => {
    response.once('finish', () => {
      if (response.statusCode === 200) void writeTrend(term, source).finally(resolve);
      else resolve();
    });
    response.once('close', () => { if (!response.writableFinished) resolve(); });
  });
  event.waitUntil?.(pending);
}

/**
 * 执行跨类型（帖子/用户/群组/标签）全局搜索。
 * 流程：
 * 1. 归一化搜索词并构造游标绑定五元组（防止游标跨用户、跨词条或跨页大小复用）；
 * 2. 在只读快照内校验历史表（登录态首页）并收集分页结果与各类型命中数；
 * 3. 仅在首页（`!after`）记录个人搜索历史，并对含公开可匿名访问命中的搜索异步上报热搜。
 */
export async function search(event: H3Event, db: Connection) {
  const params = query(event, ['q','type','cursor','limit']);
  const display = displayTerm(params.get('q') ?? '');
  const term = fold(display);
  const type = searchType(params.get('type'));
  const limit = pageLimit(params);
  const viewer = v2OptionalAuth(event)?.userId ?? null;
  // 游标绑定上下文，防止篡改参数后复用旧游标
  const binding: Binding = ['search', viewer === null ? 'guest' : String(viewer), term, type, limit];
  const token = params.get('cursor');
  const key = cursorKey(event);
  const after = token ? searchPosition(key, token, binding) : undefined;
  const hits = await snapshot(db, async () => {
    // 登录态首次搜索前先校验历史表完备性，保证写历史失败前能快速发现 Schema 缺失
    if (viewer !== null && !after) await requireHistory(db);
    return collectHits(visibleSources(db, viewer, type, { term }), term, limit, after);
  });
  const meta = { limit, next_cursor: hits.next ? encodeCursor(key, binding, hits.next) : null };
  const response = v2Ok({ sections: hits.sections, counts: hits.counts }, 'success', meta);
  // 翻页请求不重复记入历史与热搜计数
  if (!after) {
    if (viewer !== null) await recordHistory(db, viewer, term, display);
    // 仅当结果存在公开匿名可见命中的代表资源时才上报热搜，防止泄露私密内容关键词
    if (hits.firstPublic) afterSuccess(event, term, hits.firstPublic);
  }
  return response;
}

/**
 * 基于前缀匹配返回全类型搜索联想建议（在只读快照下扫描当前查看者可见数据源）。
 */
export async function suggestions(event: H3Event, db: Connection) {
  const params = query(event, ['q','limit']);
  const term = fold(displayTerm(params.get('q') ?? ''));
  const limit = pageLimit(params);
  const viewer = v2OptionalAuth(event)?.userId ?? null;
  return v2Ok(await snapshot(db, () => collectSuggestions(visibleSources(db, viewer, 'all', { term, prefix: true }), term, limit)));
}

/**
 * 查询 24 小时或 7 天窗口内的热搜词榜单（按当前查看者可见的公开命中实时复核过滤）。
 */
export async function trending(event: H3Event, db: Connection) {
  const params = query(event, ['window','limit']);
  const window = params.get('window') ?? '24h';
  if (window !== '24h' && window !== '7d') return v2BadRequest('搜索参数无效');
  const limit = pageLimit(params);
  const viewer = v2OptionalAuth(event)?.userId ?? null;
  return v2Ok(await snapshot(db, () => readTrends(db, viewer, window, limit)));
}

/**
 * 分页读取当前登录用户的个人搜索历史，返回按最近时间倒序排列的词条及签名翻页游标。
 */
export async function history(event: H3Event, db: Connection) {
  const owner = v2Auth(event).userId;
  const params = query(event, ['cursor','limit']);
  const limit = pageLimit(params);
  const binding: Binding = ['history', String(owner), '', 'all', limit];
  const key = cursorKey(event);
  const cursor = params.get('cursor');
  const after = cursor ? historyPosition(key, cursor, binding) : undefined;
  await requireHistory(db);
  const { entries, next } = await listHistory(db, owner, limit, after);
  return v2Ok(entries, 'success', { limit, next_cursor: next ? encodeCursor(key, binding, next) : null });
}

/**
 * 删除当前用户的单条搜索历史（`?q=...`）或清空全部历史（`?clear=true`），二选一互斥校验。
 */
export async function removeHistory(event: H3Event, db: Connection) {
  const owner = v2Auth(event).userId;
  const params = query(event, ['q','clear']);
  if (params.size !== 1) return v2BadRequest('请选择一个删除条件');
  const selector = params.has('q') ? { term: fold(displayTerm(params.get('q')!)) } :
    params.get('clear') === 'true' ? { clear: true as const } : v2BadRequest('删除条件无效');
  await requireHistory(db);
  return v2Ok({ deleted: await deleteHistory(db, owner, selector) });
}
