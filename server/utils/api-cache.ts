/**
 * API v2 响应缓存引擎。
 * 仅在单后端缓存模式（`singleBackendCacheEnabled`）下启用，通过“请求特征 + 隔离域 + 标签版本号 + 进程纪元”
 * 生成确定性 Redis 缓存键，支持按路由分级 TTL、确定性过期抖动、热点命中对数续期以及按标签轮转的 O(1) 逻辑失效。
 * 上游供 v2 路由/中间件调用读取、写入与写后失效；下游依赖 `cache-mode`、`cache-tags`、`observability` 与 `logging`。
 */
import { createHash } from 'node:crypto';
import { searchRequestKey } from './global-search-context';
import type Redis from 'ioredis';
import type { H3Event } from 'h3';
import { getRequestURL } from 'h3';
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

/** 缓存存储结构协议版本及各类 Redis 键前缀 */
const CACHE_SCHEMA_VERSION = '1';
const CACHE_KEY_PREFIX = 'nt:api-cache';
const HIT_KEY_PREFIX = 'nt:api-cache-hits';
const TAG_VERSION_KEY_PREFIX = 'nt:api-cache-tag:v2';

/** 从请求认证上下文中提取的最小身份字段，用于视图隔离与标签派生 */
interface CacheAuthPayload {
  userId?: number;
  sessionId?: string;
  jti?: string;
}

/** 挂载在 `H3Event.context` 上的缓存运行时依赖 */
interface CacheEventContext {
  redis?: Redis;
  auth?: CacheAuthPayload;
}

/** 路由级 TTL 策略：基础过期时间与热点续期上限 */
interface ApiCacheTtlPolicy {
  ttlSeconds: number;
  maxTtlSeconds: number;
}

/** 单次可缓存请求的完整键空间与过期策略上下文 */
export interface ApiResponseCacheContext {
  namespace: string;
  method: string;
  path: string;
  key: string;
  hitKey: string;
  cacheId: string;
  tags: string[];
  ttlSeconds: number;
  maxTtlSeconds: number;
}

/** 缓存查询三态结果：跳过（bypass）、命中（hit）或未命中（miss） */
export type ApiResponseCacheLookup<T> =
  | {
      status: 'bypass';
      reason: string;
    }
  | {
      status: 'hit';
      context: ApiResponseCacheContext;
      value: T;
    }
  | {
      status: 'miss';
      context: ApiResponseCacheContext;
    };

/** 持久化在 Redis 中的响应信封结构 */
interface StoredCacheEntry<T> {
  schema_version: string;
  cache_id: string;
  created_at: string;
  ttl_seconds: number;
  tags: string[];
  payload: T;
}

/** 提取规范化的大写 HTTP 请求方法，缺失时默认 GET */
function methodOf(event: H3Event): string {
  return (event.node.req.method || 'GET').toUpperCase();
}

/** 从事件上下文读取 Redis 客户端，不可用时返回 null */
function redisOf(event: H3Event): Redis | null {
  const context = event.context as CacheEventContext;
  return context.redis ?? null;
}

/** 从事件上下文读取当前请求的认证载荷 */
function authOf(event: H3Event): CacheAuthPayload | null {
  const context = event.context as CacheEventContext;
  return context.auth ?? null;
}

/** 计算输入字符串的 SHA-256 十六进制摘要，用于生成固定长度缓存 ID 与会话作用域哈希 */
function hash(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** 将任意路径或标签文本清洗为仅含小写字母、数字和 `:_-` 的安全 Redis 键片段 */
function normalizeKeyPart(input: string): string {
  const normalized = input
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, ':')
    .replace(/:{2,}/g, ':')
    .replace(/^:+|:+$/g, '');
  return normalized || 'root';
}

/** 容错解码 URL 路径片段，遇到非法百分号编码时回退原串 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 剥离 `/api/v2/` 前缀并拆分为解码后的非空路径段列表 */
function pathSegments(pathname: string): string[] {
  return pathname
    .replace(/^\/api\/v2\/?/, '')
    .split('/')
    .filter(Boolean)
    .map(segment => safeDecode(segment));
}

/** 判断路径段是否为正整数实体 ID */
function isNumericSegment(value: string | undefined): boolean {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value);
}

/** 规范化并向标签集合添加单个缓存失效标签 */
function addTag(tags: Set<string>, value: string): void {
  const tag = normalizeKeyPart(value);
  if (tag) tags.add(tag);
}

/** 为具体资源实体添加形如 `type:id` 的细粒度标签 */
function addEntityTag(
  tags: Set<string>,
  type: string,
  value: string | undefined
): void {
  if (!value) return;
  addTag(tags, `${type}:${value}`);
}

/** 始终追加当前访问者标签（`viewer:<id>` 或 `viewer:anonymous`），保证按视角失效与隔离 */
function addAuthenticatedViewerTag(
  tags: Set<string>,
  auth: CacheAuthPayload | null
): void {
  if (auth?.userId) {
    addTag(tags, `viewer:${auth.userId}`);
  } else {
    addTag(tags, 'viewer:anonymous');
  }
}

/** 追加帖子相关视图共同依赖的领域标签（帖子、作者、标签） */
function addCommonPostTags(tags: Set<string>): void {
  addTag(tags, 'posts');
  addTag(tags, 'users');
  addTag(tags, 'tags');
}

/** 追加群组相关视图共同依赖的领域标签（群组、用户） */
function addCommonGroupTags(tags: Set<string>): void {
  addTag(tags, 'groups');
  addTag(tags, 'users');
}

/**
 * 根据 `/api/v2/` 路径段与访问者身份派生关联缓存标签集合。
 * 返回结果按字典序排序，确保相同语义的标签集合始终生成一致的缓存身份哈希。
 */
function tagsForPath(
  pathname: string,
  auth: CacheAuthPayload | null
): string[] {
  const segments = pathSegments(pathname);
  const [root, second, third, fourth] = segments;
  const tags = new Set<string>();

  addAuthenticatedViewerTag(tags, auth);

  switch (root) {
    case 'posts':
      addCommonPostTags(tags);
      if (isNumericSegment(second)) {
        addEntityTag(tags, 'post', second);
        if (third) addEntityTag(tags, `post:${second}`, third);
      }
      if (second === 'trending') addTag(tags, 'trending');
      break;
    case 'comments':
      addCommonPostTags(tags);
      addTag(tags, 'comments');
      if (isNumericSegment(second)) {
        addEntityTag(tags, 'comment', second);
      }
      break;
    case 'users':
      addTag(tags, 'users');
      if (second === 'me') {
        addTag(tags, 'account');
        if (auth?.userId) addEntityTag(tags, 'user', String(auth.userId));
        if (third === 'posts' || third === 'bookmarks') {
          addTag(tags, 'posts');
        }
        if (third === 'groups') addTag(tags, 'groups');
        if (
          [
            'blocks',
            'mutes',
            'followers',
            'following'
          ].includes(third ?? '')
        ) {
          addTag(tags, 'relationships');
        }
      } else if (isNumericSegment(second)) {
        addEntityTag(tags, 'user', second);
        if (['posts', 'analytics'].includes(third ?? '')) {
          addTag(tags, 'posts');
        }
        if (
          [
            'followers',
            'following',
            'mutual-following'
          ].includes(third ?? '')
        ) {
          addTag(tags, 'relationships');
        }
      }
      break;
    case 'groups':
      addCommonGroupTags(tags);
      if (isNumericSegment(second)) {
        addEntityTag(tags, 'group', second);
      }
      if (second === 'by-slug') {
        addEntityTag(tags, 'group-slug', third);
      }
      if (second === 'popular') addTag(tags, 'trending');
      if (segments.includes('posts')) addTag(tags, 'posts');
      if (segments.includes('members')) addTag(tags, 'relationships');
      if (segments.includes('invites')) addTag(tags, 'account');
      if (isNumericSegment(fourth)) addEntityTag(tags, 'group-post', fourth);
      break;
    case 'chat':
      addTag(tags, 'chat');
      addCommonGroupTags(tags);
      if (isNumericSegment(third)) {
        addEntityTag(
          tags,
          second === 'groups' ? 'group' : second ?? 'chat-resource',
          third
        );
      }
      if (isNumericSegment(fourth)) {
        addEntityTag(tags, third ?? 'chat-resource', fourth);
      }
      break;
    case 'notifications':
      addTag(tags, 'notifications');
      addTag(tags, 'users');
      if (auth?.userId) addEntityTag(tags, 'user', String(auth.userId));
      if (isNumericSegment(second)) {
        addEntityTag(tags, 'notification', second);
      }
      break;
    case 'moderation':
      addTag(tags, 'moderation');
      addTag(tags, 'posts');
      addTag(tags, 'users');
      addTag(tags, 'groups');
      break;
    case 'tags':
      addTag(tags, 'tags');
      addTag(tags, 'posts');
      if (second === 'trending') addTag(tags, 'trending');
      if (second && second !== 'trending') addEntityTag(tags, 'tag', second);
      break;
    case 'auth':
      addTag(tags, 'auth');
      if (second === 'sessions') {
        addTag(tags, 'account');
        if (auth?.userId) addEntityTag(tags, 'user', String(auth.userId));
      }
      if (second === 'registration') addTag(tags, 'users');
      break;
    case 'media':
      addTag(tags, 'media');
      addTag(tags, 'posts');
      addTag(tags, 'users');
      break;
    case 'reports':
      addTag(tags, 'moderation');
      addTag(tags, 'posts');
      addTag(tags, 'users');
      break;
    default:
      addTag(tags, root || 'v2');
      break;
  }

  return [...tags].sort();
}

/**
 * 按接口实时性与变更频率分级决定基础 TTL 和热点续期上限。
 * 聊天/通知/会话最短（20s-120s），热门榜单最长（300s-900s）。
 */
function ttlPolicyForPath(pathname: string): ApiCacheTtlPolicy {
  const segments = pathSegments(pathname);
  const [root, second, third] = segments;

  if (
    root === 'chat' ||
    root === 'notifications' ||
    (root === 'auth' && second === 'sessions')
  ) {
    return { ttlSeconds: 20, maxTtlSeconds: 120 };
  }

  if (root === 'moderation') {
    return { ttlSeconds: 45, maxTtlSeconds: 240 };
  }

  if (
    (root === 'posts' && second === 'trending') ||
    (root === 'groups' && second === 'popular') ||
    (root === 'tags' && second === 'trending')
  ) {
    return { ttlSeconds: 300, maxTtlSeconds: 900 };
  }

  if (
    (root === 'posts' && isNumericSegment(second) && !third) ||
    (root === 'groups' && isNumericSegment(second) && !third) ||
    (root === 'users' && isNumericSegment(second) && !third)
  ) {
    return { ttlSeconds: 120, maxTtlSeconds: 600 };
  }

  if (
    root === 'posts' ||
    root === 'groups' ||
    root === 'users' ||
    root === 'tags'
  ) {
    return { ttlSeconds: 90, maxTtlSeconds: 480 };
  }

  return { ttlSeconds: 60, maxTtlSeconds: 300 };
}

/** 将 URL 查询参数按键值稳定排序，避免等价参数顺序不同造成缓存键分裂 */
function canonicalQuery(url: URL): string {
  const entries = [...url.searchParams.entries()].sort(
    (left, right) => {
      const keyCompare = left[0].localeCompare(right[0]);
      return keyCompare === 0
        ? left[1].localeCompare(right[1])
        : keyCompare;
    }
  );
  return new URLSearchParams(entries).toString();
}

/** 判断路径是否需要精确隔离到单个登录会话（如会话列表需标识当前会话） */
function sessionScoped(pathname: string): boolean {
  return pathname.startsWith('/api/v2/auth/sessions');
}

/**
 * 计算缓存隔离作用域：
 * - 未登录请求共享 `anonymous`；
 * - 普通已登录请求按 `user:<userId>` 隔离；
 * - 会话级接口进一步叠加会话凭证哈希前缀隔离。
 */
function scopeForRequest(
  pathname: string,
  auth: CacheAuthPayload | null
): string {
  if (!auth?.userId) return 'anonymous';
  if (!sessionScoped(pathname)) return `user:${auth.userId}`;

  const sessionToken =
    auth.sessionId || auth.jti || `user:${auth.userId}`;
  return `user:${auth.userId}:session:${hash(sessionToken).slice(0, 16)}`;
}

/** 批量拉取（必要时惰性初始化）目标标签列表在 Redis 中的当前代际版本号 */
async function tagVersions(
  redis: Redis,
  namespace: string,
  tags: string[]
): Promise<Array<[string, string]>> {
  const keys = tags.map(
    tag => `${TAG_VERSION_KEY_PREFIX}:${namespace}:${tag}`
  );
  const values = await readCacheTagVersions(redis, keys);
  return tags.map((tag, index) => [tag, values[index]!]);
}

/** 生成截断至 80 字符的可读路径段标签，便于在 Redis 中定位缓存键归属 */
function cacheLabel(pathname: string): string {
  return normalizeKeyPart(
    pathname.replace(/^\/api\/v2\/?/, '')
  ).slice(0, 80);
}

/** 校验 Redis 反序列化对象是否满足 `StoredCacheEntry` 基本结构，防脏缓存污染 */
function isStoredCacheEntry<T>(
  value: unknown
): value is StoredCacheEntry<T> {
  return (
    !!value &&
    typeof value === 'object' &&
    'schema_version' in value &&
    'cache_id' in value &&
    'payload' in value
  );
}

/**
 * 判断请求是否满足响应缓存资格；不符合条件时返回 `null` 令调用方直接回源。
 * 排除范围包括：全局搜索内部请求、非 GET 请求、非 v2 路由、跨后端可写或含强隐私/权限/副作用
 * （如阅读计数自增、已读位点推进、视角相关社交状态）的接口，以及非单后端缓存模式。
 */
function cacheCandidate(event: H3Event) {
  // 带搜索签名键的内部搜索子请求不走通用响应缓存
  if (searchRequestKey(event)) return null;
  const method = methodOf(event);
  if (method !== 'GET') return null;

  const url = getRequestURL(event);
  if (!url.pathname.startsWith('/api/v2/')) return null;
  // AI conversations contain private text and permissions can change in any backend.
  if (url.pathname === '/api/v2/ai' || url.pathname.startsWith('/api/v2/ai/')) return null;
  // 审核与举报数据实时性强且权限敏感，跳过缓存
  if (/^\/api\/v2\/(?:moderation\/(?:appeals|reports|stats|settings|users|content)|reports)(?:\/|$)/.test(url.pathname)) return null;
  // Shared session and self-profile data may be changed by other backends
  // without invalidating this Nuxt response cache.
  if (['/api/v2/auth/sessions', '/api/v2/users', '/api/v2/users/recommendations', '/api/v2/users/me', '/api/v2/users/me/settings'].includes(url.pathname.replace(/\/+$/, ''))) return null;
  const segments = pathSegments(url.pathname);
  // 帖子修订历史、收藏夹、GitHub OAuth 绑定、群组动态/成员/邀请/审计及个人私密列表均直接回源
  if (segments[0] === 'posts' && segments[2] === 'revisions') return null;
  if (segments[0] === 'users' && segments[1] === 'me' &&
      (segments[2] === 'bookmark-collections' ||
       (process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED === '1' && segments[2] === 'bookmarks' &&
        url.searchParams.has('collection_id')))) return null;
  if (segments[0] === 'users' && segments[1] === 'me' && segments[2] === 'oauth' && segments[3] === 'github') return null;
  if (segments[0] === 'feed' && segments[1] === 'groups') return null;
  if (segments[0] === 'groups' && (segments.length <= 2 || segments[2] === 'posts' ||
      segments.length === 3 && (['by-slug', 'invite-codes'].includes(segments[1] ?? '') ||
        ['members', 'invites', 'notification-preference', 'audit-logs'].includes(segments[2] ?? '')))) return null;
  if (segments.length === 3 && segments[0] === 'users' && segments[1] === 'me' &&
      ['groups', 'group-invites', 'blocks', 'mutes', 'account-statements', 'drafts', 'passkeys'].includes(segments[2] ?? '')) return null;
  // 群聊、频道消息、B22 频道扩展及通话记录实时性要求高，不缓存
  if (segments[0] === 'chat' && segments[1] === 'groups' &&
      (segments.length === 2 || (segments.length === 4 && ['channels', 'members'].includes(segments[3] ?? '')))) return null;
  if (segments[0] === 'chat' && segments[1] === 'channels' &&
      segments.length === 4 && segments[3] === 'messages') return null;
  if (isB22ChannelPath(url.pathname) || isCallHistoryPath(url.pathname)) return null;
  // Private history checks membership and advances the read marker on page one.
  if (segments[0] === 'chat' && segments[1] === 'direct-conversations' &&
      (segments.length === 2 || (segments.length === 4 && segments[3] === 'messages'))) return null;
  // Public profiles contain viewer-dependent relationship and presence data.
  if (segments.length === 2 && segments[0] === 'users' && isNumericSegment(segments[1])) return null;
  if (segments.length === 3 && segments[0] === 'users' &&
      ['followers', 'following', 'mutual-following', 'pinned-post'].includes(segments[2] ?? '')) return null;
  // Detail reads update view counts; serving cached results would skip the write.
  if (segments.length === 2 && segments[0] === 'posts' && isNumericSegment(segments[1])) return null;
  if (segments.length === 3 && segments[0] === 'posts' && ['likes', 'poll'].includes(segments[2] ?? '')) return null;
  if ((segments[0] === 'posts' || segments[0] === 'users') && segments[2] === 'analytics') return null;
  if (segments[0] === 'posts' && (segments.length === 1 || segments[1] === 'trending')) return null;
  // Tag aggregates depend on the authenticated viewer and may change through other backends.
  if (segments.length === 3 && segments[0] === 'tags' && segments[2] === 'analytics') return null;
  // 仅在确认所有写流量均经由 Nuxt 失效器（single-backend 模式）时才允许启用缓存
  if (!singleBackendCacheEnabled) return null;
  return { method, url };
}

/**
 * 构建当前请求的完整缓存上下文：
 * 将协议版本、进程纪元、命名空间、请求特征、隔离域及所有标签的当前版本号序列化后做 SHA-256，
 * 任一标签版本号轮转都会自然改变 `cacheId`，从而实现无扫描（non-scan）逻辑失效。
 */
async function buildCacheContext(
  event: H3Event,
  namespace: string,
  redis: Redis,
  { method, url }: NonNullable<ReturnType<typeof cacheCandidate>>
): Promise<ApiResponseCacheContext> {
  const auth = authOf(event);
  const tags = tagsForPath(url.pathname, auth);
  const versions = await tagVersions(redis, namespace, tags);
  const scope = scopeForRequest(url.pathname, auth);
  const identity = JSON.stringify({
    schema: CACHE_SCHEMA_VERSION,
    process_epoch: cacheProcessEpoch,
    namespace,
    method,
    path: url.pathname,
    query: canonicalQuery(url),
    scope,
    tag_versions: versions
  });
  const cacheId = hash(identity);
  const policy = ttlPolicyForPath(url.pathname);
  const label = cacheLabel(url.pathname);

  return {
    namespace,
    method,
    path: url.pathname,
    key: `${CACHE_KEY_PREFIX}:${namespace}:${label}:${cacheId}`,
    hitKey: `${HIT_KEY_PREFIX}:${namespace}:${cacheId}`,
    cacheId,
    tags,
    ttlSeconds: policy.ttlSeconds,
    maxTtlSeconds: policy.maxTtlSeconds
  };
}

/**
 * 为基础 TTL 增加确定性抖动（取 `cacheId` 首字节模抖动窗口，上限为 10% TTL 或 30 秒），
 * 防止同批写入的缓存同时失效引发雪崩。
 */
function ttlWithJitter(context: ApiResponseCacheContext): number {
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
 * 热点缓存自适应续期：递增命中计数并按 `floor(log2(hits))`（最多 5 档）成倍延长缓存 TTL，
 * 同时受 `maxTtlSeconds` 封顶保护，避免冷门数据长期占用内存。
 */
async function extendHotCacheTtl(
  redis: Redis,
  context: ApiResponseCacheContext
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

  // 通过单次 pipeline 同步刷新主缓存与命中计数器的过期时间
  const pipeline = redis.pipeline();
  pipeline.expire(context.key, nextTtl);
  pipeline.expire(context.hitKey, context.maxTtlSeconds);
  await pipeline.exec();
  return nextTtl;
}

/** 构造用于缓存命中/写入/失效及告警的结构化日志基础字段 */
function cacheLogPayload(
  event: H3Event,
  context?: ApiResponseCacheContext
): Record<string, unknown> {
  const logContext = getRequestLogContext(event);
  return {
    requestId: logContext?.requestId ?? 'unknown',
    method: methodOf(event),
    path: context?.path ?? getRequestURL(event).pathname,
    cacheId: context?.cacheId,
    tags: context?.tags
  };
}

/**
 * 查询当前请求的响应缓存。
 * - 若不满足缓存条件或 Redis 不可用/故障，返回 `bypass` 并上报降级观测指标（不阻断业务回源）；
 * - 若未命中或存储格式损坏（自动删除脏键），返回 `miss` 与后续写入所需的 `context`；
 * - 若命中则刷新热点 TTL 并返回 `hit` 及缓存载荷。
 */
export async function readApiResponseCache<T>(
  event: H3Event,
  namespace: string
): Promise<ApiResponseCacheLookup<T>> {
  const redis = redisOf(event);
  const candidate = cacheCandidate(event);
  if (!redis) {
    // 仅当请求本可缓存却缺少 Redis 时记作降级，避免不可缓存接口拉偏指标
    if (candidate) observeCacheRead('degraded');
    return { status: 'bypass', reason: 'redis_missing' };
  }
  if (!candidate) return { status: 'bypass', reason: 'not_cacheable' };

  let context: ApiResponseCacheContext | null = null;
  try {
    context = await buildCacheContext(event, namespace, redis, candidate);

    const raw = await redis.get(context.key);
    if (!raw) {
      observeCacheRead('miss');
      return { status: 'miss', context };
    }

    const parsed = JSON.parse(raw) as unknown;
    // 结构不合法的残留缓存立即清理并按 miss 回源重建
    if (!isStoredCacheEntry<T>(parsed)) {
      await redis.del(context.key);
      observeCacheRead('miss');
      return { status: 'miss', context };
    }

    const nextTtl = await extendHotCacheTtl(redis, context);
    logInfo('api-cache', {
      event: 'hit',
      ...cacheLogPayload(event, context),
      ttlSeconds: nextTtl
    });

    observeCacheRead('hit');
    return {
      status: 'hit',
      context,
      value: parsed.payload
    };
  } catch (error) {
    // Redis 读取或 JSON 解析异常时降级直连回源，保证可用性优先
    observeCacheRead('degraded');
    logWarn('api-cache', {
      event: 'read:error',
      ...cacheLogPayload(event, context ?? undefined),
      error: serializeLogError(error)
    });
    return { status: 'bypass', reason: 'redis_error' };
  }
}

/**
 * 将回源得到的业务响应写入 Redis 缓存，并初始化对应命中计数器。
 * 写入失败仅记录告警日志，不影响主请求的正常响应返回。
 */
export async function writeApiResponseCache<T>(
  event: H3Event,
  context: ApiResponseCacheContext,
  payload: T
): Promise<void> {
  if (!singleBackendCacheEnabled) return;
  const redis = redisOf(event);
  if (!redis) return;

  const ttlSeconds = ttlWithJitter(context);
  const entry: StoredCacheEntry<T> = {
    schema_version: CACHE_SCHEMA_VERSION,
    cache_id: context.cacheId,
    created_at: new Date().toISOString(),
    ttl_seconds: ttlSeconds,
    tags: context.tags,
    payload
  };

  try {
    const pipeline = redis.pipeline();
    pipeline.set(context.key, JSON.stringify(entry), 'EX', ttlSeconds);
    pipeline.set(context.hitKey, '0', 'EX', context.maxTtlSeconds);
    await pipeline.exec();
    logInfo('api-cache', {
      event: 'write',
      ...cacheLogPayload(event, context),
      ttlSeconds
    });
  } catch (error) {
    logWarn('api-cache', {
      event: 'write:error',
      ...cacheLogPayload(event, context),
      error: serializeLogError(error)
    });
  }
}

/** 识别不影响业务数据视图的认证类写操作（OTP、2FA 挑战、刷新当前令牌），免于触发全量标签失效 */
function isCacheNeutralMutation(pathname: string, method: string): boolean {
  if (pathname === '/api/v2/auth/otp') return true;
  if (pathname === '/api/v2/auth/otp/verification') return true;
  if (pathname.startsWith('/api/v2/auth/two-factor/challenges')) {
    return true;
  }
  return method === 'PATCH' && pathname === '/api/v2/auth/tokens/current';
}

/** 判断当前请求在成功执行后是否应触发响应缓存失效（仅限非搜索、非只读、非中性的 `/api/v2/` 写请求） */
export function shouldInvalidateApiResponseCache(event: H3Event): boolean {
  if (searchRequestKey(event)) return false;
  const method = methodOf(event);
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return false;

  const pathname = getRequestURL(event).pathname;
  return (
    pathname.startsWith('/api/v2/') &&
    !isCacheNeutralMutation(pathname, method)
  );
}

/** 根据写请求路径自动派生关联缓存标签并执行失效 */
export async function invalidateApiResponseCache(
  event: H3Event,
  namespace: string
): Promise<void> {
  const method = methodOf(event);
  const pathname = getRequestURL(event).pathname;
  if (isCacheNeutralMutation(pathname, method)) return;

  const tags = tagsForPath(pathname, authOf(event));
  await invalidateApiResponseCacheTags(event, namespace, tags);
}

/**
 * 批量轮转指定缓存标签的 Redis 代际版本号，使所有依赖这些标签的旧缓存立即失效。
 * 失败时记录告警不抛出，避免阻塞已提交的写操作响应。
 */
export async function invalidateApiResponseCacheTags(
  event: H3Event,
  namespace: string,
  tags: string[]
): Promise<void> {
  if (!singleBackendCacheEnabled) return;
  const redis = redisOf(event);
  if (!redis || tags.length === 0) return;

  try {
    await rotateCacheTags(redis, tags.map(tag => `${TAG_VERSION_KEY_PREFIX}:${namespace}:${tag}`));
    logInfo('api-cache', {
      event: 'invalidate',
      ...cacheLogPayload(event),
      tags
    });
  } catch (error) {
    logWarn('api-cache', {
      event: 'invalidate:error',
      ...cacheLogPayload(event),
      tags,
      error: serializeLogError(error)
    });
  }
}
