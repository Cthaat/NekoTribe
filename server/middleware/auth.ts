import type oracledb from 'oracledb';
import {
  createError,
  defineEventHandler,
  getCookie,
  getHeader,
  getRequestURL,
  setResponseHeader
} from 'h3';
import { useRuntimeConfig } from '#imports';
import { touchActiveSession } from '../utils/auth-session';
import { verifyV2SessionToken } from '../utils/auth-session-token';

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
        throw new Error('Invalid access session payload');
      }
      const active = await touchActiveSession(connection, {
        userId: payload.userId, sessionId: payload.sessionId, jti: payload.jti
      });
      if (!active) throw new Error('Access session is no longer active');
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

export default defineEventHandler(async event => {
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

  const token = extractToken(event);
  if (!token) {
    if (publicRoute) return;
    throw authError(policy, '请先登录');
  }

  let connection: oracledb.Connection | null = null;
  let verifiedPayload: CommonAuthPayload | null = null;
  try {
    const secret = String(runtimeConfig.accessSecret ?? '');
    const payload = verifyV2SessionToken(token, secret, 'access');
    if (!payload) throw authError(policy, 'Token无效或已过期');

    const context =
      event.context as unknown as AuthEventContext;
    connection = await context.getOracleConnection();
    await policy.updateSession(connection, payload, token);
    verifiedPayload = payload;
  } catch (error) {
    throw authError(policy, 'Token无效或已过期');
  } finally {
    if (connection) {
      try { await connection.close(); }
      catch { throw authError(policy, 'Token无效或已过期'); }
    }
  }
  if (verifiedPayload) {
    (event.context as unknown as AuthEventContext).auth = verifiedPayload;
  }
});
