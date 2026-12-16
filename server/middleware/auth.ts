// Nitro 全局 API 鉴权中间件。
// 职责：
// 1. 拦截已退役的 /api/v1/* 并返回 41001；为 /api/v2/* 统一追加 Cache-Control: private, no-store 防止跨端缓存污染；
// 2. 区分认证类公开端点（直接放行，避免旧 Cookie 阻塞登录/刷新）与可选鉴权公开读端点（如帖子/全局搜索）；
// 3. 提取 Cookie 或 Bearer Token 执行 JWT 验签，并针对普通业务、分片媒体、B2.3、未读摘要、搜索与聊天发现路由执行对应的数据库活跃会话核验及故障降级映射。
import { v2ServiceUnavailable } from '../utils/auth-entry-errors';
import { searchRequestKey, searchUnavailable } from '../utils/global-search-context';
import type oracledb from 'oracledb';
import {
  createError,
  defineEventHandler,
  getCookie,
  getHeader,
  getRequestURL,
  setResponseHeader,
  type H3Event
} from 'h3';
import { useRuntimeConfig } from '#imports';
import { readActiveSession, touchActiveSession } from '../utils/auth-session';
import { callHistoryDraftEnabled, chatSearchDraftEnabled, isCallHistoryPath, isChatSearchPath, isChatThreadPath } from '../utils/chat-discovery-routes';
import { b23RequestTemplate } from '~/server/utils/translation-draft';
import { sendB23Error } from '~/server/utils/b23-http';
import { verifyV2SessionToken } from '../utils/auth-session-token';
import { authorizeMediaSession } from '../utils/media-session';

const runtimeConfig = useRuntimeConfig();

// 鉴权通过后注入到 event.context.auth 的访问令牌载荷结构。
interface CommonAuthPayload {
  userId: number;
  userName?: string;
  sessionId?: string;
  jti?: string;
  type?: string;
  iat?: number;
  exp?: number;
}

// 内部哨兵异常：用于区分“数据库确认会话已撤销/过期”与“数据库/连接池临时不可用”。
class InactiveAccessSession extends Error {}
// 内部哨兵异常：用于搜索端点识别“会话本身有效但所属账号已禁用”，返回 40301 而非 40101。
class ForbiddenSearchAccount extends Error {}

// 版本化鉴权策略定义，封装路径前缀、公开路由白名单以及会话续期验证逻辑。
interface AuthVersionPolicy {
  version: 'v2';
  prefix: string;
  publicRoutes: AuthPublicRoute[];
  updateSession: (
    connection: oracledb.Connection,
    payload: CommonAuthPayload,
    token: string
  ) => Promise<void>;
}

// 鉴权中间件在 H3 event.context 上读写的扩展字段契约。
interface AuthEventContext {
  auth?: CommonAuthPayload;
  getOracleConnection: () => Promise<oracledb.Connection>;
}

// 公开路由规则：纯 RegExp 表示彻底跳过鉴权（认证入口），带 methods 的对象表示允许匿名但有 Token 时仍验签。
type AuthPublicRoute = RegExp | { pattern: RegExp; methods: string[] };

// 当前生效的 API 鉴权策略列表（目前仅服务 v2）。
const AUTH_POLICIES: AuthVersionPolicy[] = [
  {
    version: 'v2',
    prefix: '/api/v2/',
    publicRoutes: [
      /^\/api\/v2\/auth\/otp$/,
      /^\/api\/v2\/auth\/otp\/verification$/,
      /^\/api\/v2\/auth\/registration$/,
      /^\/api\/v2\/auth\/tokens$/,
      { pattern: /^\/api\/v2\/auth\/passkeys\/authentication\/(?:options|verification)$/, methods: ['POST'] },
      { pattern: /^\/api\/v2\/auth\/oauth\/github\/login\/flows(?:\/[^/]+\/complete)?$/, methods: ['POST'] },
      { pattern: /^\/api\/v2\/auth\/oauth\/github\/callback$/, methods: ['GET'] },
      /^\/api\/v2\/auth\/two-factor\/challenges(?:\/[^/]+)?$/,
      /^\/api\/v2\/auth\/tokens\/current$/,
      /^\/api\/v2\/auth\/password-reset$/,
      /^\/api\/v2\/integrations\/sentiment-flow(?:\/|$)/,
      { pattern: /^\/api\/v2\/posts$/, methods: ['GET'] },
      { pattern: /^\/api\/v2\/posts\/(?:[1-9]\d*|trending)$/, methods: ['GET'] },
      { pattern: /^\/api\/v2\/posts\/[1-9]\d*\/poll$/, methods: ['GET'] }
    ],
    // 验证访问令牌包含完整 sessionId/jti 并在 Oracle 中刷新会话活跃时间；若已被吊销则抛出 InactiveAccessSession。
    async updateSession(connection, payload) {
      if (payload.type !== 'access' || !payload.sessionId || !payload.jti) {
        throw new InactiveAccessSession('Invalid access session payload');
      }
      const active = await touchActiveSession(connection, {
        userId: payload.userId, sessionId: payload.sessionId, jti: payload.jti
      });
      if (!active) throw new InactiveAccessSession('Access session is no longer active');
    }
  }
];

// 根据请求路径前缀匹配对应的鉴权版本策略。
function getAuthPolicy(
  pathname: string
): AuthVersionPolicy | null {
  return (
    AUTH_POLICIES.find(policy =>
      pathname.startsWith(policy.prefix)
    ) ?? null
  );
}

// 查找命中当前路径与 HTTP 方法的公开路由条目。
function getPublicRoute(
  policy: AuthVersionPolicy,
  pathname: string,
  method: string
): AuthPublicRoute | undefined {
  return policy.publicRoutes.find(route => route instanceof RegExp
    ? route.test(pathname)
    : route.pattern.test(pathname) && route.methods.includes(method));
}

// 从请求中按优先级提取访问令牌：优先读取 access_token Cookie，其次剥离 Authorization 头中的 Bearer 前缀。
function extractToken(
  event: Parameters<typeof getCookie>[0]
): string | null {
  const cookieToken = getCookie(event, 'access_token');
  if (cookieToken) return cookieToken;

  const authHeader =
    getHeader(event, 'authorization') ||
    getHeader(event, 'Authorization');
  if (!authHeader) return null;

  const token = String(authHeader)
    .replace(/^Bearer\s+/i, '')
    .trim();
  return token || null;
}

// 构造统一的 v2 未认证（HTTP 401 / 业务码 40101）响应错误。
function authError(
  _policy: AuthVersionPolicy,
  message: string
) {
  return createError({
    statusCode: 401,
    statusMessage: message,
    data: {
      code: 40101,
      message,
      data: null,
      meta: null
    }
  });
}

// 聊天发现类路由在数据库会话核验不可用时抛出脱敏 503，防止将其误判为 401 触发客户端登出。
function discoveryAuthUnavailable(): never {
  throw createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: { code: 50301, message: '服务暂不可用，请稍后重试。', data: null, meta: null }
  });
}

// 执行完整的请求鉴权流程：路径分流 -> 令牌提取与格式约束 -> JWT 验签 -> 数据库活跃会话验证 -> 注入 context.auth。
async function authenticate(event: H3Event, b23: boolean) {
  const pathname = getRequestURL(event).pathname;
  // v1 历史 API 已彻底下线，禁止缓存并统一返回 410 Gone。
  if (pathname === '/api/v1' || pathname.startsWith('/api/v1/')) {
    setResponseHeader(event, 'Cache-Control', 'private, no-store');
    throw createError({
      statusCode: 410,
      statusMessage: 'Legacy API is permanently retired',
      data: {
        code: 41001,
        message: 'Legacy API is permanently retired',
        data: null,
        meta: null
      }
    });
  }
  // B3.2 公开 OpenGraph 元数据抓取接口默认免鉴权放行（可通过 NUXT_B32_ENABLE=0 关闭）。
  if (
    process.env.NUXT_B32_ENABLE !== '0' &&
    event.method === 'GET' &&
    pathname === '/api/v2/public/og-meta'
  ) {
    return;
  }
  // Browser and proxy caches must not retain API payloads across backend switches.
  if (pathname === '/api/v2' || pathname.startsWith('/api/v2/')) {
    setResponseHeader(event, 'Cache-Control', 'private, no-store');
  }
  const policy = getAuthPolicy(pathname);

  if (!policy) return;
  const publicRoute = getPublicRoute(policy, pathname, event.method);
  // Login/refresh/logout own credential handling; stale access cookies must not
  // prevent those flows. Public posts authenticate credentials when supplied.
  if (publicRoute instanceof RegExp) return;

  const summary = process.env.NEKO_UNREAD_DRAFT_COMPILED === '1' && event.method === 'GET' &&
    pathname.replace(/\/+$/, '') === '/api/v2/sync/unread-summary';
  const searchRequest = Boolean(searchRequestKey(event));
  // 全局搜索端点严格拒斥空 Cookie 或非标准 Bearer 头格式，避免畸形凭证被当作匿名请求静默降级。
  if (searchRequest) {
    const cookie = getCookie(event, 'access_token');
    const header = getHeader(event, 'authorization');
    if (cookie === '' || (cookie === undefined && header !== undefined && !/^Bearer\s+\S+$/i.test(header))) {
      throw authError(policy, 'Token无效或已过期');
    }
  }
  const token = extractToken(event);
  // 未读摘要端点当使用 Authorization 头鉴权时同样要求严格符合 Bearer 方案。
  if (summary && !getCookie(event, 'access_token') && token &&
      !/^Bearer\s+\S+$/i.test(getHeader(event, 'authorization') ?? '')) throw authError(policy, 'Token无效或已过期');
  // 未携带令牌时：允许带方法限定的公开读路由与 GET /api/v2/search* 匿名通过，其余返回 401。
  if (!token) {
    if (publicRoute || (searchRequest && event.method === 'GET' && /^\/api\/v2\/search(?:\/|$)/.test(pathname))) return;
    throw authError(policy, '请先登录');
  }

  // 分片媒体上传 init/complete 端点采用专用 authorizeMediaSession 鉴权与会话核查流程。
  if (process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' && event.method === 'POST' &&
      /^\/api\/v2\/media\/uploads\/(?:init|[^/]+\/complete)$/.test(pathname)) {
    let mediaPayload: ReturnType<typeof verifyV2SessionToken>;
    try {
      mediaPayload = verifyV2SessionToken(token, String(runtimeConfig.accessSecret ?? ''), 'access');
    } catch {
      throw authError(policy, 'Token无效或已过期');
    }
    if (!mediaPayload || (!getCookie(event, 'access_token') && !/^Bearer\s+\S+$/i.test(getHeader(event, 'authorization') ?? ''))) {
      throw authError(policy, 'Token无效或已过期');
    }
    const context = event.context as unknown as AuthEventContext;
    await authorizeMediaSession(() => context.getOracleConnection(), mediaPayload);
    context.auth = mediaPayload;
    return;
  }

  // 校验 access JWT 签名、过期时间与令牌类型。
  let payload: CommonAuthPayload | null;
  try {
    const secret = String(runtimeConfig.accessSecret ?? '');
    payload = verifyV2SessionToken(token, secret, 'access');
  } catch {
    throw authError(policy, 'Token无效或已过期');
  }
  if (!payload) throw authError(policy, 'Token无效或已过期');

  // 聊天线程、聊天搜索与通话历史的只读请求在数据库不可用时必须返回 503，避免误报 401。
  const strictDiscoveryAuth = (event.method === 'GET' || event.method === 'HEAD') && (
    (process.env.NEKO_NUXT_CHAT_THREADS_DRAFT !== '0' && isChatThreadPath(pathname)) ||
    (chatSearchDraftEnabled() && isChatSearchPath(pathname)) ||
    (callHistoryDraftEnabled() && isCallHistoryPath(pathname))
  );
  const context = event.context as unknown as AuthEventContext;
  let validatingSession = false;
  let verifiedPayload: CommonAuthPayload | null = null;
  let inactive = false;
  let connection: oracledb.Connection | null = null;
  try {
    validatingSession = true;
    connection = await context.getOracleConnection();
    if (b23) {
      // B2.3 端点只读验证会话是否仍然活跃，不执行写库续期，降低高并发 AI/文档请求的写锁开销。
      const { userId, sessionId, jti } = payload;
      if (sessionId && jti && await readActiveSession(connection, { userId, sessionId, jti })) {
        verifiedPayload = payload;
      }
    } else {
      try {
        await policy.updateSession(connection, payload, token);
        verifiedPayload = payload;
      } catch (error) {
        // 全局搜索遇到失活会话时追加核查：若会话本身未撤销未过期而仅因用户被停用，转为 40301 账号不可用。
        if (searchRequest && error instanceof InactiveAccessSession) {
          const found = await connection.execute(
            `SELECT 1 FROM n_auth_sessions s JOIN n_users u ON u.user_id=s.user_id
             WHERE s.user_id=:owner AND s.session_id=:sid AND s.access_jti=:jti
               AND s.revoked_at IS NULL AND s.access_token_expires_at > CURRENT_TIMESTAMP
               AND (u.is_active=0 OR u.status <> 'active')`,
            { owner: payload.userId, sid: payload.sessionId!, jti: payload.jti! });
          if (found.rows?.length) throw new ForbiddenSearchAccount();
        }
        throw error;
      }
    }
  } catch (error) {
    // 按业务域将数据库故障与会话失效分流处理，避免基础设施抖动被伪装成 401 登出。
    if (b23 && error instanceof Error && 'statusCode' in error && error.statusCode === 401) throw error;
    if (b23) v2ServiceUnavailable();
    if (error instanceof ForbiddenSearchAccount) {
      const message = '账号不可用';
      throw createError({ statusCode: 403, message, data: { code: 40301, message, data: null, meta: null } });
    }
    inactive = error instanceof InactiveAccessSession;
    if (summary && !inactive) v2ServiceUnavailable();
    if (searchRequest && !inactive) throw searchUnavailable();
    if (strictDiscoveryAuth && validatingSession && !inactive) discoveryAuthUnavailable();
    throw authError(policy, 'Token无效或已过期');
  } finally {
    if (connection) {
      try { await connection.close(); }
      catch {
        if (b23) v2ServiceUnavailable();
        if (summary && !inactive) v2ServiceUnavailable();
        if (searchRequest) throw searchUnavailable();
        if (strictDiscoveryAuth && verifiedPayload) discoveryAuthUnavailable();
        throw authError(policy, 'Token无效或已过期');
      }
    }
  }
  if (b23 && !verifiedPayload) throw authError(policy, 'Token无效或已过期');
  context.auth = verifiedPayload ?? payload;
}

// Nitro 中间件主入口：识别 B2.3 路由模板并在鉴权失败时输出符合 B2.3 规范的脱敏错误载荷。
export default defineEventHandler(async event => {
  const template = b23RequestTemplate(event.method, getRequestURL(event).pathname);
  try {
    await authenticate(event, template !== null);
  } catch (error) {
    if (template) return sendB23Error(event, template, error);
    throw error;
  }
});
