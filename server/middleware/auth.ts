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
import { b23AiRequestTemplate } from '~/server/utils/translation-draft';
import { sendB23Error } from '~/server/utils/b23-http';
import { verifyV2SessionToken } from '../utils/auth-session-token';
import { authorizeMediaSession } from '../utils/media-session';

const runtimeConfig = useRuntimeConfig();

interface CommonAuthPayload {
  userId: number;
  userName?: string;
  sessionId?: string;
  jti?: string;
  type?: string;
  iat?: number;
  exp?: number;
}

class InactiveAccessSession extends Error {}
class ForbiddenSearchAccount extends Error {}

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

interface AuthEventContext {
  auth?: CommonAuthPayload;
  getOracleConnection: () => Promise<oracledb.Connection>;
}

type AuthPublicRoute = RegExp | { pattern: RegExp; methods: string[] };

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

function getAuthPolicy(
  pathname: string
): AuthVersionPolicy | null {
  return (
    AUTH_POLICIES.find(policy =>
      pathname.startsWith(policy.prefix)
    ) ?? null
  );
}

function getPublicRoute(
  policy: AuthVersionPolicy,
  pathname: string,
  method: string
): AuthPublicRoute | undefined {
  return policy.publicRoutes.find(route => route instanceof RegExp
    ? route.test(pathname)
    : route.pattern.test(pathname) && route.methods.includes(method));
}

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

function discoveryAuthUnavailable(): never {
  throw createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: { code: 50301, message: '服务暂不可用，请稍后重试。', data: null, meta: null }
  });
}

async function authenticate(event: H3Event, b23: boolean) {
  const pathname = getRequestURL(event).pathname;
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
  if (
    process.env.NUXT_B32_ENABLE === '1' &&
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
  if (searchRequest) {
    const cookie = getCookie(event, 'access_token');
    const header = getHeader(event, 'authorization');
    if (cookie === '' || (cookie === undefined && header !== undefined && !/^Bearer\s+\S+$/i.test(header))) {
      throw authError(policy, 'Token无效或已过期');
    }
  }
  const token = extractToken(event);
  if (summary && !getCookie(event, 'access_token') && token &&
      !/^Bearer\s+\S+$/i.test(getHeader(event, 'authorization') ?? '')) throw authError(policy, 'Token无效或已过期');
  if (!token) {
    if (publicRoute || (searchRequest && event.method === 'GET' && /^\/api\/v2\/search(?:\/|$)/.test(pathname))) return;
    throw authError(policy, '请先登录');
  }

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

  let payload: CommonAuthPayload | null;
  try {
    const secret = String(runtimeConfig.accessSecret ?? '');
    payload = verifyV2SessionToken(token, secret, 'access');
  } catch {
    throw authError(policy, 'Token无效或已过期');
  }
  if (!payload) throw authError(policy, 'Token无效或已过期');

  const strictDiscoveryAuth = (event.method === 'GET' || event.method === 'HEAD') && (
    (process.env.NEKO_NUXT_CHAT_THREADS_DRAFT === '1' && isChatThreadPath(pathname)) ||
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
      const { userId, sessionId, jti } = payload;
      if (sessionId && jti && await readActiveSession(connection, { userId, sessionId, jti })) {
        verifiedPayload = payload;
      }
    } else {
      try {
        await policy.updateSession(connection, payload, token);
        verifiedPayload = payload;
      } catch (error) {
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

export default defineEventHandler(async event => {
  const template = b23AiRequestTemplate(event.method, getRequestURL(event).pathname);
  try {
    await authenticate(event, template !== null);
  } catch (error) {
    if (template) return sendB23Error(event, template, error);
    throw error;
  }
});
