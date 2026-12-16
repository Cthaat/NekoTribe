// Oracle SQL 查询级 Redis 缓存拦截器模块：
// 通过包装 `oracledb.Connection` 的 `execute` / `commit` / `rollback` 实现透明只读查询缓存与事务感知写失效：
// 1. 以 SQL + 绑定参数 + 执行选项 + 登录用户 + 进程纪元 + 标签版本号生成确定性缓存键，实现 O(tags) 批量失效；
// 2. 在单条连接上串行化数据库操作，保证事务内产生的待失效标签仅在提交后生效、回滚时丢弃；
// 3. 对敏感表、锁查询、实时敏感路由、流式结果集及 Redis 故障场景自动绕过并降级直查 Oracle。
import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import { getRequestURL } from 'h3';
import { invalidateApiResponseCacheTags } from './api-cache';
import { cacheProcessEpoch, singleBackendCacheEnabled } from './cache-mode';
import { isB22ChannelPath, isCallHistoryPath } from './chat-discovery-routes';
import { readCacheTagVersions, rotateCacheTags } from './cache-tags';
import { observeCacheRead } from './observability';
import {
  getRequestLogContext,
  logInfo,
  logWarn,
  serializeLogError
} from './logging';

// 使用私有 Symbol 在连接实例上记录包装状态、原始 execute 方法及当前请求缓存上下文，
// 避免污染 oracledb.Connection 的常规属性，并支持连接池复用时仅更新上下文而不重复代理
const ORACLE_QUERY_CACHE_ATTACHED: unique symbol = Symbol(
  'nekotribe.oracleQueryCacheAttached'
);
const ORACLE_QUERY_CACHE_ORIGINAL_EXECUTE: unique symbol = Symbol(
  'nekotribe.oracleQueryCacheOriginalExecute'
);
const ORACLE_QUERY_CACHE_SOURCE: unique symbol = Symbol(
  'nekotribe.oracleQueryCacheSource'
);

// 缓存数据结构版本号与 Redis 键命名空间前缀（版本号变更可自动淘汰旧格式条目）
const QUERY_CACHE_SCHEMA_VERSION = '2';
const QUERY_CACHE_KEY_PREFIX = 'nt:oracle-query-cache';
const QUERY_HIT_KEY_PREFIX = 'nt:oracle-query-cache-hits';
const QUERY_TAG_VERSION_KEY_PREFIX = 'nt:oracle-query-cache-tag:v2';

interface OracleQueryCacheAuth {
  userId?: number;
}

interface OracleQueryCacheEventContext {
  redis?: Redis;
  auth?: OracleQueryCacheAuth;
}

/** 附加了查询缓存元信息的 Oracle 连接扩展类型。 */
interface CachedOracleConnection extends oracledb.Connection {
  [ORACLE_QUERY_CACHE_ATTACHED]?: boolean;
  [ORACLE_QUERY_CACHE_ORIGINAL_EXECUTE]?: RawOracleExecute;
  [ORACLE_QUERY_CACHE_SOURCE]?: OracleQueryCacheSource;
}

/** 单次可缓存 SQL 查询计算出的 Redis 键、标签集合与基础/上限 TTL 策略。 */
interface OracleQueryCacheContext {
  key: string;
  hitKey: string;
  cacheId: string;
  tags: string[];
  ttlSeconds: number;
  maxTtlSeconds: number;
}

/** 写入 Redis 的序列化查询结果信封，读取时用于核对 schema 版本与 cacheId 一致性。 */
interface StoredOracleQueryResult {
  schema_version: string;
  cache_id: string;
  created_at: string;
  ttl_seconds: number;
  tags: string[];
  result: unknown;
}

type RawOracleExecute = (
  ...args: unknown[]
) => Promise<oracledb.Result<unknown>>;

/** 驱动查询缓存行为的请求来源元数据（支持 HTTP 事件绑定或直连无缓存模式）。 */
export interface OracleQueryCacheSource {
  event?: H3Event;
  redis?: Redis | null;
  authUserId?: number | null;
  requestId?: string;
  path?: string;
}

/** 从 H3 请求上下文提取 Redis 客户端、鉴权用户与日志追踪字段，构造缓存来源对象。 */
function cacheSourceFromEvent(
  event: H3Event
): OracleQueryCacheSource {
  const context =
    event.context as OracleQueryCacheEventContext;
  const logContext = getRequestLogContext(event);
  return {
    event,
    redis: context.redis ?? null,
    authUserId: context.auth?.userId ?? null,
    requestId: logContext?.requestId ?? 'unknown',
    path: logContext?.path ?? getRequestURL(event).pathname
  };
}

function redisOf(source: OracleQueryCacheSource): Redis | null {
  return source.redis ?? null;
}

function authUserId(source: OracleQueryCacheSource): number | null {
  return source.authUserId ?? null;
}

/** 对缓存身份载荷与 SQL 摘要做 SHA-256 哈希，生成定长安全标识。 */
function hash(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** 折叠连续空白符，使语义相同的 SQL 在不同缩进/换行下命中同一缓存键。 */
function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

/** 循环剥离 SQL 开头可能嵌套出现的多行注释与单行注释，便于准确判定语句首关键字。 */
function stripLeadingSqlComments(sql: string): string {
  let current = sql.trim();
  let previous = '';

  while (current !== previous) {
    previous = current;
    current = current
      .replace(/^--[^\n\r]*(?:\r?\n|$)/, '')
      .replace(/^\/\*[\s\S]*?\*\//, '')
      .trim();
  }

  return current;
}

/** 生成用于语句分类与关键字匹配的小写无前导注释 SQL。 */
function normalizedSqlForMatch(sql: string): string {
  return stripLeadingSqlComments(sql).toLowerCase();
}

/**
 * 判断 SQL 是否属于允许进入查询缓存的纯只读语句：
 * 仅允许 SELECT / WITH 开头，排除序列递增（NEXTVAL）、行锁（FOR UPDATE）、动态可见性函数及敏感表。
 */
function isCacheableSelectSql(sql: string): boolean {
  const normalized = normalizedSqlForMatch(sql);
  if (
    !(
      normalized.startsWith('select ') ||
      normalized.startsWith('with ')
    )
  ) {
    return false;
  }

  if (/\bnextval\b/i.test(normalized)) return false;
  if (/\bfor\s+update\b/i.test(normalized)) return false;
  // Visibility can change independently of the rows directly referenced here.
  if (/\bfn_can_view_post\s*\(/i.test(normalized)) return false;
  if (isSensitiveSql(normalized)) return false;

  return true;
}

/**
 * 识别涉及凭证、会话、隐私关系、强实时草稿/投票、AI 对话或权限检查函数的敏感 SQL，禁止缓存。
 */
function isSensitiveSql(normalizedSql: string): boolean {
  return [
    'password_hash',
    'access_token',
    'refresh_token',
    'access_jti',
    'refresh_jti',
    'verification_code',
    'n_auth_sessions',
    'n_user_sessions',
    'n_user_settings',
    'n_user_blocks',
    'n_user_mutes',
    'n_post_poll',
    'n_post_drafts',
    'n_user_pinned_posts',
    'n_post_markdown',
    'n_moderation_user_restrictions',
    'n_user_follows',
    'fn_get_user_relationship',
    'n_ai_conversations',
    'n_ai_messages',
    'fn_has_group_permission'
  ].some(token => normalizedSql.includes(token));
}

/**
 * 识别对业务缓存结果无影响的“中性写操作”（仅刷新会话活跃时间且不涉及吊销），
 * 避免每个已认证请求的会话续活写库都触发全局鉴权/用户缓存失效。
 */
function isCacheNeutralMutationSql(sql: string): boolean {
  const normalized = normalizedSqlForMatch(sql);
  return (
    normalized.includes('update n_auth_sessions') &&
    normalized.includes('last_accessed_at') &&
    !normalized.includes('revoked_at')
  ) || (
    normalized.includes('update n_user_sessions') &&
    normalized.includes('last_accessed_at')
  );
}

/** 判断 SQL 是否为会改变数据状态的 DML 或匿名 PL/SQL 块。 */
function isMutatingSql(sql: string): boolean {
  const normalized = normalizedSqlForMatch(sql);
  return /^(insert|update|delete|merge|begin|declare)\b/.test(normalized);
}

/** 将标签或键片段规范为小写安全字符集，用于构造规范化 Redis 键名。 */
function normalizeKeyPart(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, ':')
    .replace(/:{2,}/g, ':')
    .replace(/^:+|:+$/g, '') || 'generic';
}

/** 去除表名中的引号与 Schema 前缀并统一转小写。 */
function normalizeTableName(input: string): string {
  return input
    .replace(/^"+|"+$/g, '')
    .replace(/^[\w$#]+\./, '')
    .toLowerCase();
}

/** 静态提取 SQL 中 `FROM / JOIN / UPDATE / INSERT INTO / DELETE FROM / MERGE INTO` 引用的表名集合。 */
function tableRefs(sql: string): string[] {
  const refs = new Set<string>();
  const normalized = normalizedSqlForMatch(sql);
  const patterns = [
    /\bfrom\s+([a-z0-9_$#."]+)/gi,
    /\bjoin\s+([a-z0-9_$#."]+)/gi,
    /\bupdate\s+([a-z0-9_$#."]+)/gi,
    /\binsert\s+into\s+([a-z0-9_$#."]+)/gi,
    /\bdelete\s+from\s+([a-z0-9_$#."]+)/gi,
    /\bmerge\s+into\s+([a-z0-9_$#."]+)/gi
  ];

  for (const pattern of patterns) {
    for (const match of normalized.matchAll(pattern)) {
      if (match[1]) refs.add(normalizeTableName(match[1]));
    }
  }

  return [...refs].sort();
}

function addTag(tags: Set<string>, value: string): void {
  tags.add(normalizeKeyPart(value));
}

/**
 * 根据 SQL 文本及引用的表名推导关联业务域标签，确保写操作能跨关联视图联动失效读缓存
 * （例如修改评论或媒体时同步失效帖子与用户相关缓存）。
 */
function addDomainTags(
  tags: Set<string>,
  normalizedSql: string,
  tables: string[]
): void {
  const joined = `${normalizedSql} ${tables.join(' ')}`;

  if (/tweet|post|timeline|bookmark|like|reply|retweet/.test(joined)) {
    addTag(tags, 'posts');
    addTag(tags, 'tweets');
    addTag(tags, 'users');
    addTag(tags, 'tags');
    addTag(tags, 'media');
  }

  if (/comment/.test(joined)) {
    addTag(tags, 'comments');
    addTag(tags, 'posts');
    addTag(tags, 'users');
  }

  if (/user|follow|block|mute/.test(joined)) {
    addTag(tags, 'users');
  }

  if (/group|member|invite|audit/.test(joined)) {
    addTag(tags, 'groups');
  }

  if (/notification/.test(joined)) {
    addTag(tags, 'notifications');
  }

  if (/chat|channel|message|conversation|reaction/.test(joined)) {
    addTag(tags, 'chat');
    addTag(tags, 'groups');
  }

  if (/tag|hashtag/.test(joined)) {
    addTag(tags, 'tags');
    addTag(tags, 'posts');
  }

  if (/media|upload|avatar/.test(joined)) {
    addTag(tags, 'media');
    addTag(tags, 'posts');
    addTag(tags, 'users');
  }

  if (/moderation|report|appeal|statement|policy/.test(joined)) {
    addTag(tags, 'moderation');
    addTag(tags, 'posts');
    addTag(tags, 'users');
  }

  if (/session|auth|account/.test(joined)) {
    addTag(tags, 'auth');
    addTag(tags, 'account');
  }
}

/**
 * 组装单条 SQL 对应的完整缓存标签列表：包含全局 `oracle`、表级 `table:*`、业务域标签及查看者维度标签。
 */
function tagsForSql(
  sql: string,
  source: OracleQueryCacheSource
): string[] {
  const tags = new Set<string>(['oracle']);
  const normalized = normalizedSqlForMatch(sql);
  const tables = tableRefs(sql);

  for (const table of tables) {
    addTag(tags, `table:${table}`);
  }

  addDomainTags(tags, normalized, tables);

  const userId = authUserId(source);
  if (userId) {
    addTag(tags, `viewer:${userId}`);
  } else {
    addTag(tags, 'viewer:anonymous');
  }

  return [...tags].sort();
}

/**
 * 按业务域的实时性要求分级返回基础 TTL 与热点续期上限 TTL（秒）：
 * 聊天/通知/账号鉴权最短（20s/120s），审核次之（45s/240s），内容/群组/用户较长（90s/480s）。
 */
function ttlPolicyForTags(tags: string[]): {
  ttlSeconds: number;
  maxTtlSeconds: number;
} {
  const tagSet = new Set(tags);

  if (
    tagSet.has('chat') ||
    tagSet.has('notifications') ||
    tagSet.has('auth') ||
    tagSet.has('account')
  ) {
    return { ttlSeconds: 20, maxTtlSeconds: 120 };
  }

  if (tagSet.has('moderation')) {
    return { ttlSeconds: 45, maxTtlSeconds: 240 };
  }

  if (
    tagSet.has('posts') ||
    tagSet.has('tweets') ||
    tagSet.has('groups') ||
    tagSet.has('users') ||
    tagSet.has('tags')
  ) {
    return { ttlSeconds: 90, maxTtlSeconds: 480 };
  }

  return { ttlSeconds: 60, maxTtlSeconds: 300 };
}

/**
 * 递归规范化绑定参数与执行选项：统一 Date/bigint/Buffer 表示并对对象键排序，
 * 确保等价参数（即便属性声明顺序不同）计算出完全一致的 cacheId。
 */
function normalizeForCache(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value)) {
    return {
      type: 'buffer',
      sha256: hash(value.toString('base64'))
    };
  }
  if (Array.isArray(value)) {
    return value.map(item => normalizeForCache(item));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(
      value as Record<string, unknown>
    ).sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(
      entries.map(([key, item]) => [
        key,
        normalizeForCache(item)
      ])
    );
  }
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'symbol') return value.toString();
  return value;
}

function executeOptionsFromArgs(args: unknown[]): unknown {
  return args.length >= 3 ? args[2] : undefined;
}

/**
 * 递归检测查询结果中是否包含无法无损 JSON 序列化的值（如 Buffer、自定义类/LOB 实例、函数等）。
 */
function hasUnsupportedResultValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return false;
  }
  if (typeof value === 'bigint') return false;
  if (value instanceof Date) return false;
  if (Buffer.isBuffer(value)) return true;
  if (Array.isArray(value)) {
    return value.some(item => hasUnsupportedResultValue(item));
  }
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      return true;
    }
    return Object.values(value).some(item =>
      hasUnsupportedResultValue(item)
    );
  }
  return true;
}

/**
 * 仅允许非流式（无 resultSet）、已物化 `rows` 且所有字段均可安全 JSON 往返的查询结果写入缓存。
 */
function isCacheableResult(
  result: oracledb.Result<unknown>
): boolean {
  const candidate = result as {
    resultSet?: unknown;
    rows?: unknown;
  };
  if (candidate.resultSet) return false;
  if (candidate.rows === undefined) return false;
  return !hasUnsupportedResultValue(candidate.rows);
}

function jsonStringifyCache(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? item.toString() : item
  );
}

/** 批量读取当前 SQL 关联的所有标签版本号，用于拼接到缓存身份键中实现 O(tags) 逻辑失效。 */
async function queryTagVersions(
  redis: Redis,
  tags: string[]
): Promise<Array<[string, string]>> {
  const keys = tags.map(
    tag => `${QUERY_TAG_VERSION_KEY_PREFIX}:oracle:${tag}`
  );
  const values = await readCacheTagVersions(redis, keys);
  return tags.map((tag, index) => [tag, values[index]!]);
}

/**
 * 构造单次查询的完整缓存上下文（主缓存键、热点命中计数键、cacheId、标签及 TTL 策略）。
 * 将 `cacheProcessEpoch` 与标签版本号纳入哈希，进程重启或任一关联标签轮转都会自然命中新键。
 */
async function buildQueryCacheContext(
  source: OracleQueryCacheSource,
  sql: string,
  binds: unknown,
  options: unknown,
  redis: Redis
): Promise<OracleQueryCacheContext> {
  const tags = tagsForSql(sql, source);
  const tagVersions = await queryTagVersions(redis, tags);
  const policy = ttlPolicyForTags(tags);
  const identity = JSON.stringify({
    schema: QUERY_CACHE_SCHEMA_VERSION,
    process_epoch: cacheProcessEpoch,
    sql: normalizeSql(sql),
    binds: normalizeForCache(binds),
    options: normalizeForCache(options),
    auth_user_id: authUserId(source),
    tag_versions: tagVersions
  });
  const cacheId = hash(identity);
  const label = normalizeKeyPart(
    tableRefs(sql)[0] ?? source.path ?? 'oracle'
  );

  return {
    key: `${QUERY_CACHE_KEY_PREFIX}:oracle:${label}:${cacheId}`,
    hitKey: `${QUERY_HIT_KEY_PREFIX}:oracle:${cacheId}`,
    cacheId,
    tags,
    ttlSeconds: policy.ttlSeconds,
    maxTtlSeconds: policy.maxTtlSeconds
  };
}

/**
 * 基于 `cacheId` 前缀计算确定性 TTL 抖动（10% 范围且上限 30 秒），错峰过期以减轻缓存雪崩。
 */
function ttlWithJitter(context: OracleQueryCacheContext): number {
  const jitterRange = Math.max(
    1,
    Math.min(30, Math.floor(context.ttlSeconds * 0.1))
  );
  const jitter =
    Number.parseInt(context.cacheId.slice(0, 2), 16) %
    jitterRange;
  return Math.min(context.maxTtlSeconds, context.ttlSeconds + jitter);
}

/**
 * 热点查询自适应续期：每次缓存命中递增计数，并按 `log2(hits)` 阶梯放大 TTL（最多放大至 6 倍且受 maxTtlSeconds 封顶）。
 */
async function extendHotQueryTtl(
  redis: Redis,
  context: OracleQueryCacheContext
): Promise<number> {
  const hits = await redis.incr(context.hitKey);
  const boostSteps = Math.min(
    5,
    Math.floor(Math.log2(Math.max(hits, 1)))
  );
  const nextTtl = Math.min(
    context.maxTtlSeconds,
    context.ttlSeconds * (1 + boostSteps)
  );

  const pipeline = redis.pipeline();
  pipeline.expire(context.key, nextTtl);
  pipeline.expire(context.hitKey, context.maxTtlSeconds);
  await pipeline.exec();
  return nextTtl;
}

function queryLogPayload(
  source: OracleQueryCacheSource,
  context: OracleQueryCacheContext,
  sql: string
): Record<string, unknown> {
  return {
    requestId: source.requestId ?? 'unknown',
    path: source.path ?? 'oracle',
    cacheId: context.cacheId,
    tags: context.tags,
    sqlHash: hash(normalizeSql(sql))
  };
}

/**
 * 尝试从 Redis 读取查询缓存并校验 schema 版本与 cacheId 完整性；
 * 命中后自动触发热点 TTL 续期并上报 `hit` 指标，异常时上报 `degraded` 并降级回源。
 */
async function readOracleQueryCache(
  source: OracleQueryCacheSource,
  redis: Redis,
  context: OracleQueryCacheContext,
  sql: string
): Promise<oracledb.Result<unknown> | null> {
  try {
    const raw = await redis.get(context.key);
    if (!raw) {
      observeCacheRead('miss');
      return null;
    }

    const parsed = JSON.parse(raw) as StoredOracleQueryResult;
    if (
      parsed.schema_version !== QUERY_CACHE_SCHEMA_VERSION ||
      parsed.cache_id !== context.cacheId
    ) {
      await redis.del(context.key);
      observeCacheRead('miss');
      return null;
    }

    const ttlSeconds = await extendHotQueryTtl(redis, context);
    logInfo('oracle-query-cache', {
      event: 'hit',
      ...queryLogPayload(source, context, sql),
      ttlSeconds
    });
    observeCacheRead('hit');
    return parsed.result as oracledb.Result<unknown>;
  } catch (error) {
    observeCacheRead('degraded');
    logWarn('oracle-query-cache', {
      event: 'read:error',
      ...queryLogPayload(source, context, sql),
      error: serializeLogError(error)
    });
    return null;
  }
}

/**
 * 将可缓存的 Oracle 查询结果与初始命中计数（0）通过 Redis pipeline 原子写入。
 */
async function writeOracleQueryCache(
  source: OracleQueryCacheSource,
  redis: Redis,
  context: OracleQueryCacheContext,
  sql: string,
  result: oracledb.Result<unknown>
): Promise<void> {
  if (!isCacheableResult(result)) return;

  const ttlSeconds = ttlWithJitter(context);
  const entry: StoredOracleQueryResult = {
    schema_version: QUERY_CACHE_SCHEMA_VERSION,
    cache_id: context.cacheId,
    created_at: new Date().toISOString(),
    ttl_seconds: ttlSeconds,
    tags: context.tags,
    result
  };

  try {
    const pipeline = redis.pipeline();
    pipeline.set(
      context.key,
      jsonStringifyCache(entry),
      'EX',
      ttlSeconds
    );
    pipeline.set(context.hitKey, '0', 'EX', context.maxTtlSeconds);
    await pipeline.exec();
    logInfo('oracle-query-cache', {
      event: 'write',
      ...queryLogPayload(source, context, sql),
      ttlSeconds
    });
  } catch (error) {
    logWarn('oracle-query-cache', {
      event: 'write:error',
      ...queryLogPayload(source, context, sql),
      error: serializeLogError(error)
    });
  }
}

/**
 * 轮转受影响标签在查询缓存中的版本号，并在存在 HTTP 请求上下文时联动失效上层 v2 API 响应缓存。
 */
async function invalidateOracleQueryCacheTags(
  source: OracleQueryCacheSource,
  redis: Redis,
  tags: string[],
  sql: string
): Promise<void> {
  if (tags.length === 0) return;

  try {
    await rotateCacheTags(redis, tags.map(tag => `${QUERY_TAG_VERSION_KEY_PREFIX}:oracle:${tag}`));
    if (source.event) {
      await invalidateApiResponseCacheTags(source.event, 'v2', tags);
    }
    logInfo('oracle-query-cache', {
      event: 'invalidate',
      requestId: source.requestId ?? 'unknown',
      path: source.path ?? 'oracle',
      tags,
      sqlHash: hash(normalizeSql(sql))
    });
  } catch (error) {
    logWarn('oracle-query-cache', {
      event: 'invalidate:error',
      requestId: source.requestId ?? 'unknown',
      path: source.path ?? 'oracle',
      tags,
      sqlHash: hash(normalizeSql(sql)),
      error: serializeLogError(error)
    });
  }
}

/**
 * 为 Oracle 连接挂载带事务感知的查询缓存拦截器：
 * - 单后端缓存未启用时直接返回原连接；
 * - 同一池化连接若已挂载过拦截器，仅刷新其 `ORACLE_QUERY_CACHE_SOURCE` 指向当前请求，避免重复代理；
 * - 包装 `execute` / `commit` / `rollback` 并通过 `inConnectionOrder` 串行化，保证事务提交/回滚与标签失效顺序一致。
 */
export function attachOracleQueryCacheWithSource(
  source: OracleQueryCacheSource,
  connection: oracledb.Connection
): oracledb.Connection {
  if (!singleBackendCacheEnabled) return connection;
  const cachedConnection = connection as CachedOracleConnection;
  cachedConnection[ORACLE_QUERY_CACHE_SOURCE] = source;

  // 池化连接可能被多个请求依次复用：只需替换 source，切勿重复包装 execute/commit/rollback
  if (cachedConnection[ORACLE_QUERY_CACHE_ATTACHED]) {
    return connection;
  }

  cachedConnection[ORACLE_QUERY_CACHE_ORIGINAL_EXECUTE] =
    connection.execute.bind(connection) as RawOracleExecute;

  // 记录当前连接未提交写操作累积的待失效标签，以及串行执行队列尾指针
  const pendingTags = new Set<string>();
  let operations = Promise.resolve();
  // 将同一连接上的 execute / commit / rollback 严格按调用顺序排队执行，防止并发读写竞态破坏 pendingTags
  function inConnectionOrder<T>(action: () => Promise<T>): Promise<T> {
    const result = operations.then(action);
    operations = result.then(() => undefined, () => undefined);
    return result;
  }
  const currentSource = () => cachedConnection[ORACLE_QUERY_CACHE_SOURCE] ?? source;
  async function invalidatePending(current: OracleQueryCacheSource, sql: string) {
    const redis = redisOf(current);
    if (redis && pendingTags.size) {
      await invalidateOracleQueryCacheTags(current, redis, [...pendingTags], sql);
    }
  }
  if (typeof connection.commit === 'function') {
    const commit = connection.commit.bind(connection);
    cachedConnection.commit = (() => inConnectionOrder(async () => {
      const current = currentSource();
      try {
        await commit();
      } catch (error) {
        // The server may have committed before a connection error was reported.
        // 数据库端可能在网络中断前已完成提交，因此异常时也必须先失效待提交标签防止返回脏缓存
        await invalidatePending(current, 'commit');
        throw error;
      }
      await invalidatePending(current, 'commit');
      pendingTags.clear();
    })) as oracledb.Connection['commit'];
  }
  if (typeof connection.rollback === 'function') {
    const rollback = connection.rollback.bind(connection);
    cachedConnection.rollback = (() => inConnectionOrder(async () => {
      await rollback();
      // 事务回滚后数据未变更，直接丢弃未提交写操作收集的待失效标签
      pendingTags.clear();
    })) as oracledb.Connection['rollback'];
  }

  cachedConnection.execute = ((
    ...args: unknown[]
  ): Promise<oracledb.Result<unknown>> => inConnectionOrder(async () => {
    const activeSource = currentSource();
    const originalExecute =
      cachedConnection[ORACLE_QUERY_CACHE_ORIGINAL_EXECUTE];
    if (!originalExecute) {
      throw new Error('Oracle query cache original execute missing');
    }

    const sql = typeof args[0] === 'string' ? args[0] : '';
    if (!sql) {
      return await originalExecute(...args);
    }

    const redis = redisOf(activeSource);
    const binds = args.length >= 2 ? args[1] : undefined;
    const options = executeOptionsFromArgs(args);

    // 强一致性/高实时性/个性化路由白名单排除：这些接口必须直读 Oracle 最新状态，不走查询缓存
    const sourcePath = (activeSource.path ?? '').split('?')[0] ?? '';
    const isAiPath = sourcePath === '/api/v2/ai' || sourcePath.startsWith('/api/v2/ai/');
    const isSettingsPath = sourcePath.replace(/\/+$/, '') === '/api/v2/users/me/settings';
    const isStatementPath = /^\/api\/v2\/(?:users\/me\/account-statements|(?:moderation\/(?:appeals|reports|stats|settings|users|content)|reports))(?:\/|$)/.test(sourcePath);
    const isRelationshipPath = /^\/api\/v2\/users(?:\/(?:recommendations|me\/avatar|me\/(?:blocks|mutes)(?:\/[^/]+)?|[^/]+\/(?:followers|following|mutual-following)))?\/*$/.test(sourcePath);
    const isRegistrationPath = sourcePath.replace(/\/+$/, '') === '/api/v2/auth/registration';
    const isDirectMessagePath = /^\/api\/v2\/chat\/direct-conversations(?:\/|$)/.test(sourcePath);
    const isChatChannelPath = /^\/api\/v2\/chat\/(?:groups(?:\/[^/]+\/(?:channels|members))?|channels\/[^/]+(?:\/(?:read-status|mute-status|messages))?|messages\/[^/]+(?:\/(?:pin-status|reactions))?)\/*$/.test(sourcePath);
    const isGroupReadPath = /^\/api\/v2\/(?:groups(?:\/(?:by-slug\/)?[^/]+)?|users\/me\/groups|feed\/groups)\/*$/.test(sourcePath);
    const isGroupMembershipPath = /^\/api\/v2\/(?:groups\/(?:invite-codes\/|invites\/[^/]+\/responses(?:\/|$)|[^/]+\/(?:members|ownership|invites|posts|notification-preference|audit-logs|knowledge-docs)(?:\/|$))|users\/me\/group-invites\/*$)/.test(sourcePath);
    const isPostLikersPath = /^\/api\/v2\/posts\/[^/]+\/likes\/*$/.test(sourcePath);
    const isPostDraftOrPollPath = /^\/api\/v2\/(?:users\/me\/drafts|posts\/[^/]+\/poll)(?:\/|$)/.test(sourcePath);
    const isPinnedPostPath = /^\/api\/v2\/users\/[^/]+\/pinned-post\/*$/.test(sourcePath);
    const isCredentialPath = /^\/api\/v2\/(?:auth|users\/me)\/(?:passkeys|oauth\/github)(?:\/|$)/.test(sourcePath);
    const isAnalyticsPath = /^\/api\/v2\/(?:posts|users)\/[^/]+\/analytics(?:\/|$)/.test(sourcePath);
    const isFeedbackPath = /^\/api\/v2\/(?:posts(?:\/trending)?|recommendations\/feedback)\/*$/.test(sourcePath);
    let cacheContext: OracleQueryCacheContext | undefined;
    // 仅当无未提交写标签、当前不在事务中、不属于实时排除路由且 SQL 本身可缓存时，才尝试查缓存
    const cacheEligible = pendingTags.size === 0 && !connection.transactionInProgress && !isAiPath && !isSettingsPath && !isStatementPath && !isRelationshipPath && !isRegistrationPath && !isDirectMessagePath && !isChatChannelPath && !isGroupReadPath && !isGroupMembershipPath && !isPostLikersPath && !isPostDraftOrPollPath && !isPinnedPostPath && !isCredentialPath && !isAnalyticsPath && !isFeedbackPath && isCacheableSelectSql(sql);
    if (cacheEligible && redis) {
      try {
        const context = await buildQueryCacheContext(
          activeSource,
          sql,
          binds,
          options,
          redis
        );
        const cached = await readOracleQueryCache(
          activeSource,
          redis,
          context,
          sql
        );
        if (cached) return cached;
        cacheContext = context;
      } catch (error) {
        observeCacheRead('degraded');
        logWarn('oracle-query-cache', {
          event: 'bypass:error',
          requestId: activeSource.requestId ?? 'unknown',
          path: activeSource.path ?? 'oracle',
          sqlHash: hash(normalizeSql(sql)),
          error: serializeLogError(error)
        });
      }
    } else if (cacheEligible && sourcePath !== 'oracle:direct') observeCacheRead('degraded');

    const result = await originalExecute(...args);
    // 实际产生行变更的非中性写语句会收集关联标签；自动提交模式立即失效，显式事务则延迟到 commit 时失效
    if (isMutatingSql(sql) && !isCacheNeutralMutationSql(sql) && result.rowsAffected !== 0) {
      for (const tag of tagsForSql(sql, activeSource)) pendingTags.add(tag);
    }
    if (pendingTags.size && connection.transactionInProgress === false) {
      await invalidatePending(activeSource, sql);
      pendingTags.clear();
    }
    // 仅在非事务状态下回写未命中的只读查询，避免将未提交事务内的中间态写入共享缓存
    if (cacheContext && redis && !connection.transactionInProgress) {
      await writeOracleQueryCache(activeSource, redis, cacheContext, sql, result);
    }
    return result;
  })) as oracledb.Connection['execute'];

  cachedConnection[ORACLE_QUERY_CACHE_ATTACHED] = true;
  return connection;
}

/**
 * 清除连接上绑定的 HTTP 请求缓存来源，将其重置为直连无缓存模式（用于连接池签出隔离）。
 */
export function clearOracleQueryCacheSource(
  connection: oracledb.Connection
): oracledb.Connection {
  const cachedConnection = connection as CachedOracleConnection;
  if (cachedConnection[ORACLE_QUERY_CACHE_ATTACHED]) {
    cachedConnection[ORACLE_QUERY_CACHE_SOURCE] = {
      redis: null,
      requestId: 'direct',
      path: 'oracle:direct'
    };
  }
  return connection;
}

/**
 * 为 H3 请求获取的 Oracle 连接绑定查询缓存上下文；通话记录与 B22 频道发现接口跳过缓存直接读取快照。
 */
export function attachOracleQueryCache(
  event: H3Event,
  connection: oracledb.Connection
): oracledb.Connection {
  const path = getRequestURL(event).pathname;
  // Discovery ACL, readiness and rows must come from the Oracle snapshot.
  if (isCallHistoryPath(path) || isB22ChannelPath(path)) return connection;

  return attachOracleQueryCacheWithSource(
    cacheSourceFromEvent(event),
    connection
  );
}
