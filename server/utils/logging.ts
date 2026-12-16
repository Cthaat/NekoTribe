/**
 * 服务端结构化请求日志上下文与敏感信息脱敏模块。
 * 在请求入口创建并同时绑定到 `H3Event.context` 和 `AsyncLocalStorage` 以便跨异步调用链共享 `requestId`；
 * 在采集与打印阶段自动遮蔽敏感查询参数、隐藏高隐私端点查询串，并脱敏会话 ID 与群邀请码路径。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { H3Event } from 'h3';
import {
  getHeader,
  getRequestURL,
  setResponseHeader
} from 'h3';
import { getClientIp } from './client-ip';
import { correlationId } from './observability';

/** 绑定到单次 HTTP 请求生命周期的脱敏日志上下文 */
export interface RequestLogContext {
  requestId: string;
  startAt: number;
  method: string;
  rawUrl: string;
  path: string;
  query: Record<string, string>;
  ip: string;
  userAgent: string;
  client: {
    platform: string;
    route: string;
    component: string;
    source: string;
    referer: string;
  };
}

/** 归一化后的可序列化日志错误结构 */
export interface SerializedLogError {
  name?: string;
  message: string;
  statusCode?: number;
  statusMessage?: string;
  data?: unknown;
  stack?: string;
}

/** `H3Event.context` 上挂载请求日志上下文的内部字段形态 */
interface RequestLogCarrier {
  requestLog?: RequestLogContext;
}

/** 跨异步调用链隐式透传当前请求日志上下文的存储容器 */
const requestLogStorage =
  new AsyncLocalStorage<RequestLogContext>();

/** 必须打码脱敏的查询参数名黑名单（令牌、密码、OAuth code、预览目标 URL 等） */
const SENSITIVE_QUERY_KEYS = new Set([
  'access_token',
  'refresh_token',
  'token',
  'password',
  'new_password',
  'confirm_password',
  'authorization',
  'cookie',
  'secret',
  'client_secret',
  'code',
  'url'
]);
const REDACTED_VALUE = '[redacted]';
const githubCallback = '/api/v2/auth/oauth/github/callback';
const linkPreview = '/api/v2/links/preview';

/**
 * 判断该路径是否应整段忽略查询参数，防止 OAuth 授权码、预览外链、指标过滤参数或用户搜索关键词进入日志。
 */
function omitQuery(path: string): boolean {
  const normalized = path.replace(/\/+$/, '');
  return normalized === githubCallback || normalized === linkPreview || normalized === '/metrics' ||
    /^\/api\/v2\/(?:search(?:\/(?:suggestions|trending))?|users\/me\/search-history)$/.test(normalized);
}

/** 结构类型守卫：判断未知对象是否为 H3Event */
function isH3Event(event: unknown): event is H3Event {
  return (
    !!event &&
    typeof event === 'object' &&
    'context' in event &&
    'node' in event
  );
}

/** 将请求头值规范化为非空字符串（数组逗号拼接，缺失或空串统一记作 `-`） */
function headerValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.join(',');
  }
  return typeof value === 'string' && value.length > 0
    ? value
    : '-';
}

/** 递归将任意错误附加数据转为安全可 JSON 序列化的值（函数/Symbol/BigInt 等回退为字符串） */
function toSerializable(value: unknown): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toSerializable);
  }

  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([key, item]) => [key, toSerializable(item)]
      )
    );
  }

  return String(value);
}

/** 获取经过代理策略校验与格式规范化的客户端 IP */
function requestIp(event: H3Event): string {
  return getClientIp(event);
}

/** 提取 URL 查询参数为扁平键值对象 */
function queryRecord(url: URL): Record<string, string> {
  return Object.fromEntries(url.searchParams.entries());
}

/** 判定查询键是否属于敏感凭据（精确命中黑名单或匹配 `*_token`/`*_secret`/`*password*` 命名规律） */
function isSensitiveKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return (
    SENSITIVE_QUERY_KEYS.has(normalized) ||
    normalized.endsWith('_token') ||
    normalized.endsWith('_secret') ||
    normalized.includes('password')
  );
}

/** 对已提取的查询参数字典执行敏感值遮蔽 */
function sanitizeQueryRecord(
  query: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(query).map(([key, value]) => [
      key,
      isSensitiveKey(key) ? REDACTED_VALUE : value
    ])
  );
}

/** 原地遮蔽 `URLSearchParams` 中的敏感参数值 */
function sanitizeSearchParams(searchParams: URLSearchParams): void {
  for (const key of Array.from(searchParams.keys())) {
    if (isSensitiveKey(key)) {
      searchParams.set(key, REDACTED_VALUE);
    }
  }
}

/**
 * 脱敏路径中的敏感凭据段：
 * - 将 `/api/v2/auth/sessions/<id>` 替换为 `[session]`（保留字面路由 `others`）；
 * - 将群组邀请码路由中的邀请码段替换为 `[invite]`。
 */
function sanitizeSessionPath(value: string): string {
  return value
    .replace(/^(\/api\/v2\/auth\/sessions\/)([^/]+)(\/?)$/, (path: string, prefix: string, id: string, suffix: string) =>
      id === 'others' ? path : `${prefix}[session]${suffix}`)
    .replace(/^(\/(?:api\/v2\/groups\/invite-codes|groups\/invite)\/)[^/]+/, '$1[invite]');
}

/**
 * 脱敏完整 URL 或站内相对路径字符串（用于 `rawUrl`、`route`、`source`、`referer`）。
 * 优先按 WHATWG URL 解析处理整段查询丢弃、敏感参数打码与路径凭据替换；
 * 若遇到畸形 URL 无法解析，则回退正则表达式遮蔽常见凭据参数。
 */
function sanitizeUrlLikeValue(value: string): string {
  if (!value || value === '-') {
    return value;
  }

  try {
    const url = new URL(value, 'http://localhost');
    if (omitQuery(url.pathname)) {
      url.search = '';
      url.hash = '';
    } else sanitizeSearchParams(url.searchParams);
    url.pathname = sanitizeSessionPath(url.pathname);
    const sanitized =
      url.pathname + url.search + url.hash;
    // 原串为绝对 http(s) URL 时保留协议与主机，否则仅输出相对路径部分
    return value.startsWith('http://') ||
      value.startsWith('https://')
      ? url.toString()
      : sanitized;
  } catch {
    return value.replace(
      /([?&](?:access_token|refresh_token|token|password|new_password|confirm_password|authorization|secret|client_secret|code)=)[^&#\s]*/gi,
      `$1${REDACTED_VALUE}`
    );
  }
}

/**
 * 为进入的 H3 请求初始化脱敏日志上下文：
 * 1. 生成或采信单值 `x-request-id` 作为关联 ID（若客户端发送多个同名头则丢弃以防注入）；
 * 2. 收集并脱敏路径、查询串与前端透传的 `x-client-*`/Referer 字段；
 * 3. 同时挂载至 `event.context`、`AsyncLocalStorage` 以及 `x-request-id` 响应头。
 */
export function createRequestLogContext(
  event: H3Event
): RequestLogContext {
  // 优先读取 headersDistinct，仅当请求携带唯一一个 x-request-id 头时才交给 correlationId 校验复用
  const requestIds = event.node.req.headersDistinct?.['x-request-id'];
  const requestId = correlationId(requestIds
    ? requestIds.length === 1 ? requestIds[0] : undefined
    : getHeader(event, 'x-request-id'));
  const url = getRequestURL(event);
  const context: RequestLogContext = {
    requestId,
    startAt: Date.now(),
    method: event.node.req.method || 'UNKNOWN',
    rawUrl: sanitizeUrlLikeValue(
      event.node.req.url || url.pathname
    ),
    path: sanitizeSessionPath(url.pathname),
    query: omitQuery(url.pathname) ? {} : sanitizeQueryRecord(queryRecord(url)),
    ip: requestIp(event),
    userAgent:
      getHeader(event, 'user-agent')?.toString() ||
      'unknown',
    client: {
      platform: headerValue(
        event.node.req.headers['x-client-platform']
      ),
      route: headerValue(
        event.node.req.headers['x-client-route']
      ),
      component: headerValue(
        event.node.req.headers['x-client-component']
      ),
      source: headerValue(
        event.node.req.headers['x-client-source']
      ),
      referer: headerValue(
        event.node.req.headers['x-client-referer'] ||
          event.node.req.headers.referer
      )
    }
  };
  context.client.route = sanitizeUrlLikeValue(
    context.client.route
  );
  context.client.source = sanitizeUrlLikeValue(
    context.client.source
  );
  context.client.referer = sanitizeUrlLikeValue(
    context.client.referer
  );

  (event.context as RequestLogCarrier).requestLog = context;
  // 注入异步本地存储，使未显式传参 event 的深层服务函数也能读取同一 requestId
  requestLogStorage.enterWith(context);
  setResponseHeader(event, 'x-request-id', requestId);

  return context;
}

/**
 * 获取当前请求日志上下文：优先从显式传入的 H3Event 读取，缺省时回退到当前异步链的 `AsyncLocalStorage`。
 */
export function getRequestLogContext(
  event: unknown
): RequestLogContext | null {
  if (!isH3Event(event)) {
    return requestLogStorage.getStore() ?? null;
  }

  return (
    (event.context as RequestLogCarrier).requestLog ??
    requestLogStorage.getStore() ??
    null
  );
}

/**
 * 将未知错误对象（支持 H3Error、嵌套 `cause` 及 ofetch `response`）序列化为结构化日志字段。
 */
export function serializeLogError(
  error: unknown
): SerializedLogError {
  const candidate = error as {
    name?: string;
    message?: string;
    statusCode?: number;
    statusMessage?: string;
    data?: unknown;
    cause?: {
      statusCode?: number;
      statusMessage?: string;
      data?: unknown;
    };
    response?: {
      status?: number;
      statusText?: string;
      _data?: unknown;
    };
    stack?: string;
  };

  return {
    name: candidate.name,
    message: candidate.message ?? String(error),
    statusCode:
      candidate.statusCode ??
      candidate.cause?.statusCode ??
      candidate.response?.status,
    statusMessage:
      candidate.statusMessage ??
      candidate.cause?.statusMessage ??
      candidate.response?.statusText,
    data: toSerializable(
      candidate.data ??
        candidate.cause?.data ??
        candidate.response?._data
    ),
    stack: candidate.stack
  };
}

/** 输出日志前的兜底脱敏：确保调用方直接传入的 `rawUrl` 或会话路径 `path` 不会绕过敏感段遮蔽 */
function safeLogPaths(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => {
    const sessionPath = key === 'path' && typeof value === 'string' && value.startsWith('/api/v2/auth/sessions/');
    return [key, typeof value === 'string' && (sessionPath || key === 'rawUrl') ? sanitizeUrlLikeValue(value) : value];
  }));
}

/** 输出带模块作用域前缀且经过路径脱敏的 INFO 级结构化日志 */
export function logInfo(
  scope: string,
  payload: Record<string, unknown>
): void {
  console.info(`[${scope}]`, safeLogPaths(payload));
}

/** 输出带模块作用域前缀且经过路径脱敏的 WARN 级结构化日志 */
export function logWarn(
  scope: string,
  payload: Record<string, unknown>
): void {
  console.warn(`[${scope}]`, safeLogPaths(payload));
}

/** 输出带模块作用域前缀且经过路径脱敏的 ERROR 级结构化日志 */
export function logError(
  scope: string,
  payload: Record<string, unknown>
): void {
  console.error(`[${scope}]`, safeLogPaths(payload));
}
