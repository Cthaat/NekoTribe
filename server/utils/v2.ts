// v2 API 核心路由包装、数据库访问原语与请求参数解析工具库：
// 1. `defineV2Handler` 统一托管请求日志、v2 响应缓存读写/失效与 Oracle 连接生命周期；
// 2. 提供标准化 v2 响应信封与语义化 HTTP 异常工厂（400/401/403/404/409/422/500）；
// 3. 封装 Oracle 行查询/执行/序列原语，以及类型安全的请求体、路由参数、查询参数与分页解析函数。
import type { H3Event } from 'h3';
import { searchRequestKey, searchUnavailable } from './global-search-context';
import {
  createError,
  defineEventHandler,
  getQuery,
  getResponseHeader,
  getRouterParam,
  readBody,
  removeResponseHeader,
  setResponseHeader
} from 'h3';
import oracledb from 'oracledb';
import {
  invalidateApiResponseCache,
  readApiResponseCache,
  shouldInvalidateApiResponseCache,
  writeApiResponseCache
} from './api-cache';
import {
  getRequestLogContext,
  logError,
  logInfo,
  serializeLogError
} from './logging';
import { getClientIp } from './client-ip';

/** Oracle 查询返回的单行键值记录类型（列名默认大写）。 */
export type V2DbRecord = Record<string, unknown>;
/** 供 `defineV2Handler` 包装的 v2 业务处理函数签名，由框架自动注入并回收 Oracle 连接。 */
export type V2RouteHandler<T> = (
  event: H3Event,
  connection: oracledb.Connection
) => Promise<V2Response<T>>;

/** 挂载在 `event.context` 上、由前置中间件注入的连接工厂与鉴权载荷形状。 */
interface V2EventContext {
  getOracleConnection: () => Promise<oracledb.Connection>;
  auth?: V2AuthPayload;
}

/** 分页查询规范化结果，其中 `start` / `end` 为适配 Oracle 1-based ROWNUM 的闭区间边界。 */
interface V2PageState {
  page: number;
  page_size: number;
  start: number;
  end: number;
}

/** 构造标准 v2 成功响应信封（`code: 200`）。 */
export function v2Ok<T>(
  data: T,
  message = 'success',
  meta: V2Meta | null = null
): V2Response<T> {
  return {
    code: 200,
    message,
    data,
    meta
  };
}

/**
 * 定义标准 v2 API 事件处理器：
 * 串联结构化请求起止/异常日志、API 级 Redis 响应缓存读写与写后失效，以及 `v2WithConnection` 连接托管。
 * 对全局搜索路由自动脱敏路径查询串、query 与响应 meta，防止用户搜索词落入日志。
 */
export function defineV2Handler<T>(
  handler: V2RouteHandler<T>
) {
  return defineEventHandler(
    async (event): Promise<V2Response<T>> => {
      const context = getRequestLogContext(event);
      const startAt = Date.now();
      const auth = v2OptionalAuth(event);
      // 识别全局搜索请求并在日志中裁剪 query 与 meta，避免敏感检索关键词落盘
      const searchRequest = Boolean(searchRequestKey(event));
      const path = context?.path ?? (searchRequest ? event.path.split('?', 1)[0] : event.path);

      logInfo('v2:handler:start', {
        requestId: context?.requestId ?? 'unknown',
        method:
          context?.method ||
          event.node.req.method ||
          'UNKNOWN',
        path,
        query: searchRequest ? {} : context?.query ?? {},
        authUserId: auth?.userId ?? null
      });

      try {
        // 优先查询 API 级响应缓存，命中时直接返回无需申请 Oracle 连接
        const cached = await readApiResponseCache<
          V2Response<T>
        >(event, 'v2');
        if (cached.status === 'hit') {
          logInfo('v2:handler:cache_hit', {
            requestId: context?.requestId ?? 'unknown',
            path,
            cacheId: cached.context.cacheId,
            tags: cached.context.tags,
            durationMs: Date.now() - startAt
          });
          return cached.value;
        }

        const response = await v2WithConnection(
          event,
          connection => handler(event, connection)
        );
        // 仅在读缓存未命中且业务返回 2xx 时写入响应缓存
        if (
          cached.status === 'miss' &&
          response.code >= 200 &&
          response.code < 300
        ) {
          await writeApiResponseCache(
            event,
            cached.context,
            response
          );
        }
        // 写操作（非只读方法）成功返回 2xx 后，按路由标签触发相关 API 响应缓存失效
        if (
          response.code >= 200 &&
          response.code < 300 &&
          shouldInvalidateApiResponseCache(event)
        ) {
          await invalidateApiResponseCache(event, 'v2');
        }
        logInfo('v2:handler:success', {
          requestId: context?.requestId ?? 'unknown',
          path,
          code: response.code,
          message: response.message,
          meta: searchRequest ? undefined : response.meta,
          durationMs: Date.now() - startAt
        });
        return response;
      } catch (error) {
        logError('v2:handler:error', {
          requestId: context?.requestId ?? 'unknown',
          path,
          durationMs: Date.now() - startAt,
          error: serializeLogError(error)
        });
        throw error;
      }
    }
  );
}

/** 构造分页响应 `meta` 对象并计算是否存在下一页（`has_next`）。 */
export function v2PageMeta(
  page: number,
  pageSize: number,
  total: number
): V2Meta {
  return {
    page,
    page_size: pageSize,
    total,
    has_next: page * pageSize < total
  };
}

/** 抛出携带标准 v2 错误信封的 H3 异常，默认业务码为 `statusCode * 100 + 1`。 */
export function v2Throw(
  statusCode: number,
  message: string,
  code = statusCode * 100 + 1
): never {
  throw createError({
    statusCode,
    message,
    data: {
      code,
      message,
      data: null,
      meta: null
    } satisfies V2Response<null>
  });
}

/** 抛出 400 参数校验失败异常（业务码 40001）。 */
export function v2BadRequest(
  message = '请求参数错误'
): never {
  return v2Throw(400, message, 40001);
}

/** 抛出 401 未认证或令牌失效异常（业务码 40101）。 */
export function v2Unauthorized(
  message = '未认证或 token 无效'
): never {
  return v2Throw(401, message, 40101);
}

/** 抛出 403 权限不足异常（业务码 40301）。 */
export function v2Forbidden(message = '权限不足'): never {
  return v2Throw(403, message, 40301);
}

/** 抛出 404 目标资源不存在异常（业务码 40401）。 */
export function v2NotFound(message = '资源不存在'): never {
  return v2Throw(404, message, 40401);
}

/** 抛出 409 资源状态冲突异常（业务码 40901）。 */
export function v2Conflict(message = '资源冲突'): never {
  return v2Throw(409, message, 40901);
}

/** 抛出 422 业务规则校验不通过异常（业务码 42201）。 */
export function v2Unprocessable(
  message = '业务规则不允许'
): never {
  return v2Throw(422, message, 42201);
}

/** 抛出 500 服务端内部异常（业务码 50001）。 */
export function v2ServerError(
  message = '服务器内部错误'
): never {
  return v2Throw(500, message, 50001);
}

/** 要求当前请求已通过鉴权中间件认证，否则立即抛出 401。 */
export function v2Auth(event: H3Event): V2AuthPayload {
  const context =
    event.context as unknown as V2EventContext;
  if (!context.auth?.userId) {
    v2Unauthorized();
  }
  return context.auth;
}

/** 读取可选的登录态信息，匿名请求返回 `null` 而不抛错。 */
export function v2OptionalAuth(
  event: H3Event
): V2AuthPayload | null {
  const context =
    event.context as unknown as V2EventContext;
  return context.auth ?? null;
}

/** 从请求上下文获取已绑定当前请求查询缓存源的 Oracle 连接。 */
export async function v2Connection(
  event: H3Event
): Promise<oracledb.Connection> {
  const context =
    event.context as unknown as V2EventContext;
  return await context.getOracleConnection();
}

/** 连接获取或释放失败时的统一错误转换：搜索路由返回 503 搜索不可用，其余路由返回 500。 */
function connectionFailure(event: H3Event): never {
  if (searchRequestKey(event)) throw searchUnavailable();
  return v2ServerError();
}

/**
 * 托管 Oracle 连接的借用与归还生命周期：
 * - 获取连接失败按路由契约抛错；
 * - 执行 `handler` 后在 `finally` 中必关连接，若关闭连接失败则回滚本次处理新写入的 `set-cookie` 响应头后再报错。
 */
export async function v2WithConnection<T>(
  event: H3Event,
  handler: (
    connection: oracledb.Connection
  ) => Promise<V2Response<T>>
): Promise<V2Response<T>> {
  // 快照进入 handler 前已有的 set-cookie 头，防止连接关闭失败时错误响应仍携带新下发的会话 cookie
  const existingCookies = getResponseHeader(event, 'set-cookie');
  const cookiesBeforeHandler = Array.isArray(existingCookies) ? [...existingCookies] : existingCookies;
  let connection: oracledb.Connection;
  try { connection = await v2Connection(event); }
  catch { connectionFailure(event); }
  try {
    return await handler(connection);
  } finally {
    try { await connection.close(); }
    catch {
      // A committed database write is not undone by a close failure. Avoid
      // publishing additional client cookie state with the error response.
      if (cookiesBeforeHandler === undefined) removeResponseHeader(event, 'set-cookie');
      else setResponseHeader(event, 'set-cookie', cookiesBeforeHandler);
      connectionFailure(event);
    }
  }
}

/** 执行查询并以对象数组形式（`OUT_FORMAT_OBJECT`）返回全部结果行。 */
export async function v2Rows(
  connection: oracledb.Connection,
  sql: string,
  binds: oracledb.BindParameters = {}
): Promise<V2DbRecord[]> {
  const result = await connection.execute<V2DbRecord>(
    sql,
    binds,
    {
      outFormat: oracledb.OUT_FORMAT_OBJECT
    }
  );
  return result.rows ?? [];
}

/** 执行查询并返回首行记录，无结果时返回 `null`。 */
export async function v2One(
  connection: oracledb.Connection,
  sql: string,
  binds: oracledb.BindParameters = {}
): Promise<V2DbRecord | null> {
  const rows = await v2Rows(connection, sql, binds);
  return rows[0] ?? null;
}

/** 执行 DML 写语句并返回受影响行数（默认开启 `autoCommit`，多步事务需显式传入 `false`）。 */
export async function v2Execute(
  connection: oracledb.Connection,
  sql: string,
  binds: oracledb.BindParameters = {},
  autoCommit = true
): Promise<number> {
  const result = await connection.execute(sql, binds, {
    autoCommit
  });
  return result.rowsAffected ?? 0;
}

/** 从指定的 Oracle Sequence 获取下一个主键值（`sequenceName` 应仅来自服务端受控常量）。 */
export async function v2NextId(
  connection: oracledb.Connection,
  sequenceName: string
): Promise<number> {
  const row = await v2One(
    connection,
    `SELECT ${sequenceName}.NEXTVAL AS ID FROM dual`
  );
  if (!row) v2ServerError('序列生成失败');
  return v2Number(row.ID);
}

/** 执行聚合计数查询并提取 `TOTAL` 列数值，无结果行时回退为 `0`。 */
export async function v2Count(
  connection: oracledb.Connection,
  sql: string,
  binds: oracledb.BindParameters = {}
): Promise<number> {
  const row = await v2One(connection, sql, binds);
  return row ? v2Number(row.TOTAL) : 0;
}

/** 校验任意输入为非数组 JSON 对象，否则抛出 400。 */
export function v2Record(
  value: unknown
): Record<string, unknown> {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    return value as Record<string, unknown>;
  }
  v2BadRequest('请求体必须是 JSON 对象');
}

/** 读取并校验当前请求的 JSON 对象请求体。 */
export async function v2Body(
  event: H3Event
): Promise<Record<string, unknown>> {
  return v2Record(await readBody<unknown>(event));
}

/** 将原始标量安全转换为字符串（支持 string/number/boolean），其余类型返回 `fallback`。 */
export function v2String(
  value: unknown,
  fallback = ''
): string {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value);
  }
  return fallback;
}

/** 将输入转为非空字符串，空串或不可转换值统一返回 `null`。 */
export function v2StringOrNull(
  value: unknown
): string | null {
  const result = v2String(value);
  return result.length > 0 ? result : null;
}

/** 从请求体读取必填字符串并去除首尾空白，为空时抛出 400。 */
export function v2RequiredString(
  body: Record<string, unknown>,
  key: string
): string {
  const value = v2String(body[key]).trim();
  if (!value) v2BadRequest(`${key} 不能为空`);
  return value;
}

/** 从请求体读取可选字符串字段，`undefined`/`null` 保留为 `undefined` 以区分“未传”与“置空”。 */
export function v2OptionalString(
  body: Record<string, unknown>,
  key: string
): string | undefined {
  const value = body[key];
  if (value === undefined || value === null)
    return undefined;
  return v2String(value);
}

/** 将 number / bigint / 数值字符串安全解析为有限浮点数，无效值返回 `fallback`。 */
export function v2Number(
  value: unknown,
  fallback = 0
): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/** 解析可空数值：`null`/`undefined`/空串及非有限数均返回 `null`。 */
export function v2NullableNumber(
  value: unknown
): number | null {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return null;
  }
  const parsed = v2Number(value, Number.NaN);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 要求输入为大于 0 的有效数值（常用于主键 ID），不合法时抛出 400。 */
export function v2RequiredNumber(
  value: unknown,
  name = 'id'
): number {
  const parsed = v2NullableNumber(value);
  if (!parsed || parsed <= 0)
    v2BadRequest(`${name} 参数错误`);
  return parsed;
}

/** 读取必填路径参数，缺失时抛出 400。 */
export function v2RouterParam(
  event: H3Event,
  key: string
): string {
  const value = getRouterParam(event, key);
  if (!value) v2BadRequest(`${key} 参数错误`);
  return value;
}

/** 读取并校验正数路径参数。 */
export function v2RouterNumber(
  event: H3Event,
  key: string
): number {
  return v2RequiredNumber(v2RouterParam(event, key), key);
}

/** 兼容 Oracle 数值标志（`1`/`0`）与字符串（`'1'`/`'true'`/`'yes'`）的布尔解析器。 */
export function v2Boolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    return ['1', 'true', 'yes'].includes(
      value.toLowerCase()
    );
  }
  return false;
}

/** 将布尔语义值转为 Oracle 惯用的 `1` / `0` 整数标志。 */
export function v2BoolNumber(value: unknown): number {
  return v2Boolean(value) ? 1 : 0;
}

/** 将 `Date` 或日期字符串规范化为 ISO-8601 字符串；无法解析为日期时保留原文本，空值返回 `null`。 */
export function v2DateString(
  value: unknown
): string | null {
  if (value instanceof Date) return value.toISOString();
  const text = v2String(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime())
    ? text
    : date.toISOString();
}

/** 解析数据库 CLOB/VARCHAR 中存储的 JSON 值：字符串尝试 `JSON.parse`，失败则回退保留原字符串。 */
export function v2JsonValue(value: unknown): V2Json | null {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return null;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value) as V2Json;
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value as V2Json[];
  if (typeof value === 'object') {
    return value as { [key: string]: V2Json };
  }
  return null;
}

/** 将输入归一化为去除首尾空白后的非空字符串数组，非数组输入返回空数组。 */
export function v2StringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => v2String(item).trim())
    .filter(item => item.length > 0);
}

/** 将输入归一化为有效数字数组，自动剔除空值与非法项。 */
export function v2NumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => v2NullableNumber(item))
    .filter((item): item is number => item !== null);
}

/** 读取指定查询参数并转为字符串。 */
export function v2QueryString(
  event: H3Event,
  key: string,
  fallback = ''
): string {
  const query = getQuery(event);
  return v2String(query[key], fallback);
}

/** 读取正数查询参数，非正数或缺失时回退为 `fallback`。 */
export function v2QueryNumber(
  event: H3Event,
  key: string,
  fallback: number
): number {
  const query = getQuery(event);
  const parsed = v2Number(query[key], fallback);
  return parsed > 0 ? parsed : fallback;
}

/**
 * 解析并钳制分页参数（`page` 限定 1..10000，`page_size` 限定 1..100），
 * 同时换算 Oracle 分页所需的 1-based 闭区间 `[start, end]`。
 */
export function v2Page(event: H3Event): V2PageState {
  const page = Math.min(
    Math.max(v2QueryNumber(event, 'page', 1), 1),
    10000
  );
  const pageSize = Math.min(
    Math.max(v2QueryNumber(event, 'page_size', 20), 1),
    100
  );
  return {
    page,
    page_size: pageSize,
    start: (page - 1) * pageSize + 1,
    end: page * pageSize
  };
}

/** 提取当前请求的可信客户端 IP 地址。 */
export function v2RequestIp(event: H3Event): string {
  return getClientIp(event);
}

/** 提取请求 `User-Agent` 头，缺失时返回 `'unknown'`。 */
export function v2UserAgent(event: H3Event): string {
  return (
    event.node.req.headers['user-agent']?.toString() ||
    'unknown'
  );
}

/** 构造无数据载荷的 v2 成功响应（`data: null`），常用于删除、状态变更等操作。 */
export function v2Null(message: string): V2Response<null> {
  return v2Ok<null>(null, message);
}
