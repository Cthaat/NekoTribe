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

function query(event: H3Event, allowed: string[]) {
  return readParams(event.node.req.url ?? '', allowed);
}

function cursorKey(event: H3Event): Buffer {
  const key = searchRequestKey(event);
  if (!Buffer.isBuffer(key)) return v2NotFound();
  return key;
}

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

async function snapshot<T>(db: Connection, read: () => Promise<T>): Promise<T> {
  await db.execute('SET TRANSACTION READ ONLY');
  try { return await read(); }
  finally { await db.rollback(); }
}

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

export async function search(event: H3Event, db: Connection) {
  const params = query(event, ['q','type','cursor','limit']);
  const display = displayTerm(params.get('q') ?? '');
  const term = fold(display);
  const type = searchType(params.get('type'));
  const limit = pageLimit(params);
  const viewer = v2OptionalAuth(event)?.userId ?? null;
  const binding: Binding = ['search', viewer === null ? 'guest' : String(viewer), term, type, limit];
  const token = params.get('cursor');
  const key = cursorKey(event);
  const after = token ? searchPosition(key, token, binding) : undefined;
  const hits = await snapshot(db, async () => {
    if (viewer !== null && !after) await requireHistory(db);
    return collectHits(visibleSources(db, viewer, type, { term }), term, limit, after);
  });
  const meta = { limit, next_cursor: hits.next ? encodeCursor(key, binding, hits.next) : null };
  const response = v2Ok({ sections: hits.sections, counts: hits.counts }, 'success', meta);
  if (!after) {
    if (viewer !== null) await recordHistory(db, viewer, term, display);
    if (hits.firstPublic) afterSuccess(event, term, hits.firstPublic);
  }
  return response;
}

export async function suggestions(event: H3Event, db: Connection) {
  const params = query(event, ['q','limit']);
  const term = fold(displayTerm(params.get('q') ?? ''));
  const limit = pageLimit(params);
  const viewer = v2OptionalAuth(event)?.userId ?? null;
  return v2Ok(await snapshot(db, () => collectSuggestions(visibleSources(db, viewer, 'all', { term, prefix: true }), term, limit)));
}

export async function trending(event: H3Event, db: Connection) {
  const params = query(event, ['window','limit']);
  const window = params.get('window') ?? '24h';
  if (window !== '24h' && window !== '7d') return v2BadRequest('搜索参数无效');
  const limit = pageLimit(params);
  const viewer = v2OptionalAuth(event)?.userId ?? null;
  return v2Ok(await snapshot(db, () => readTrends(db, viewer, window, limit)));
}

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

export async function removeHistory(event: H3Event, db: Connection) {
  const owner = v2Auth(event).userId;
  const params = query(event, ['q','clear']);
  if (params.size !== 1) return v2BadRequest('请选择一个删除条件');
  const selector = params.has('q') ? { term: fold(displayTerm(params.get('q')!)) } :
    params.get('clear') === 'true' ? { clear: true as const } : v2BadRequest('删除条件无效');
  await requireHistory(db);
  return v2Ok({ deleted: await deleteHistory(db, owner, selector) });
}
