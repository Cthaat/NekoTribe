/**
 * 统一 HTTP 请求传输层（app/composables/useApi.ts）
 * 职责：封装基于 ofetch 的 `apiFetch`，统一处理 SSR/CSR 接口基址解析、服务端认证头透传、
 * 客户端设备指纹与链路追踪请求头、日志敏感字段脱敏、认证会话变更中断保护、未读访问观测、
 * 浏览器端单次 401 令牌刷新重放，以及面向用户展示的错误消息归一化。
 */
import { getCurrentInstance } from 'vue';
import type { $Fetch, FetchError, FetchOptions, MappedResponseType } from 'ofetch';
import { withJsonAccept } from '~/utils/apiHeaders';
import { captureUnreadAccess } from '../services/unread-access';
import { authQueueFor } from '../services/auth-request-queue';
import { resolveApiRequestBase } from '../utils/apiBase';

// This transport also targets external Rust/Nuxt deployments. Its options should
// not recursively depend on every locally generated Nitro route return type.
export type ApiFetchOptions<R extends 'json' | 'blob' | 'stream' = 'json'> = FetchOptions<R>;
export type ApiFetchBody =
  ApiFetchOptions extends { body?: infer TBody }
    ? TBody | undefined
    : never;
type ApiFetchHeaders =
  ApiFetchOptions extends { headers?: infer THeaders }
    ? THeaders
    : HeadersInit;

/** Vue 当前组件实例类型描述符，用于提取调用来源组件名写入追踪头 */
interface ComponentDescriptor {
  name?: string;
  __name?: string;
}

/** 结构化日志与错误解析使用的扁平化 API 错误快照 */
interface SerializedApiError {
  name?: string;
  message: string;
  statusCode?: number;
  statusMessage?: string;
  data?: unknown;
  stack?: string;
}

interface ApiErrorResponse {
  status?: number;
  statusText?: string;
  _data?: unknown;
}

/** 兼容 ofetch / FetchError / 自定义业务异常的原始错误载体形状 */
interface ApiErrorCarrier {
  name?: string;
  message?: string;
  stack?: string;
  statusCode?: number;
  statusMessage?: string;
  data?: unknown;
  response?: ApiErrorResponse;
  cause?: unknown;
  originalMessage?: string;
}

type NuxtAppContext = ReturnType<typeof tryUseNuxtApp>;
/** 持久化于 localStorage 的浏览器设备指纹键名 */
const DEVICE_FINGERPRINT_KEY = 'nekotribe:device-fingerprint';

/** 递归将任意错误载荷转换为可安全序列化输出的基础值/纯对象结构 */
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

/** 从异常对象及其底层 HTTP 响应中提取统一的错误诊断快照 */
function serializeApiError(error: unknown): SerializedApiError {
  const candidate = error as ApiErrorCarrier;

  return {
    name: candidate.name,
    message: candidate.message ?? String(error),
    statusCode:
      candidate.statusCode ?? candidate.response?.status,
    statusMessage:
      candidate.statusMessage ??
      candidate.response?.statusText,
    data: toSerializable(
      candidate.data ?? candidate.response?._data
    ),
    stack: candidate.stack
  };
}

type CommonErrorKey =
  | 'operationFailed'
  | 'unknownError'
  | 'networkError';

const commonErrorFallbacks: Record<CommonErrorKey, string> = {
  operationFailed: 'Operation failed',
  unknownError: 'Unknown error',
  networkError: 'Network error'
};

/** 优先通过 Nuxt `$i18n` 翻译通用错误文案，在上下文不可用时回退至内置英文文案 */
function translateCommonError(key: CommonErrorKey): string {
  const fallback = commonErrorFallbacks[key];
  try {
    const nuxtApp = tryUseNuxtApp();
    const i18n = nuxtApp?.$i18n as
      | { t?: (messageKey: string) => unknown }
      | undefined;
    if (typeof i18n?.t !== 'function') {
      return fallback;
    }
    const translated = i18n.t(`common.${key}`);
    if (
      typeof translated === 'string' &&
      translated.trim().length > 0
    ) {
      return translated;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

/** 读取非空字符串字段并裁剪首尾空白 */
function readMessageField(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * 对错误响应载荷执行广度优先遍历（最大深度限制 + 循环引用防重），
 * 按优先级提取第一条可读的业务错误提示文本。
 */
function collectPayloadMessage(
  payload: unknown,
  maxDepth = 4
): string | null {
  const queue: Array<{ value: unknown; depth: number }> = [
    { value: payload, depth: 0 }
  ];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth > maxDepth) {
      continue;
    }
    const candidate = current.value;
    if (
      candidate === null ||
      candidate === undefined ||
      visited.has(candidate)
    ) {
      continue;
    }
    visited.add(candidate);

    if (typeof candidate === 'string') {
      const message = readMessageField(candidate);
      if (message) {
        return message;
      }
      continue;
    }

    if (Array.isArray(candidate)) {
      candidate.forEach(item => {
        queue.push({
          value: item,
          depth: current.depth + 1
        });
      });
      continue;
    }

    if (typeof candidate !== 'object') {
      continue;
    }

    const record = candidate as Record<string, unknown>;
    const directMessageKeys = [
      'message',
      'detail',
      'error',
      'errorMessage',
      'statusMessage',
      'reason'
    ];
    for (const key of directMessageKeys) {
      const message = readMessageField(record[key]);
      if (message) {
        return message;
      }
    }

    if (record.data !== undefined) {
      queue.push({
        value: record.data,
        depth: current.depth + 1
      });
    }
    if (record.error !== undefined) {
      queue.push({
        value: record.error,
        depth: current.depth + 1
      });
    }
    if (record.errors !== undefined) {
      queue.push({
        value: record.errors,
        depth: current.depth + 1
      });
    }
  }

  return null;
}

/** 判断消息是否为底层技术细节（过长文本、裸状态短语、堆栈、网络/解析异常），避免直接展示给用户 */
function isTechnicalErrorMessage(message: string): boolean {
  const normalized = message.trim();
  if (!normalized) {
    return true;
  }

  if (normalized.length > 240) {
    return true;
  }

  if (
    /^(unauthorized|forbidden|not found|bad request|internal server error)$/i.test(
      normalized
    )
  ) {
    return true;
  }

  return (
    /\[(GET|POST|PUT|PATCH|DELETE)\]\s*"/i.test(normalized) ||
    /request failed/i.test(normalized) ||
    /failed to fetch/i.test(normalized) ||
    /network ?error/i.test(normalized) ||
    /timeout/i.test(normalized) ||
    /ecconn|econnrefused|enotfound|etimedout/i.test(normalized) ||
    /cannot read properties/i.test(normalized) ||
    /unexpected token/i.test(normalized) ||
    /json parse/i.test(normalized) ||
    /at\s+\S+\s+\(.+\)/i.test(normalized)
  );
}

/** 判断错误文本是否指向网络连接失败或超时 */
function isNetworkErrorMessage(message: string): boolean {
  return (
    /failed to fetch/i.test(message) ||
    /network ?error/i.test(message) ||
    /timeout/i.test(message) ||
    /ecconn|econnrefused|enotfound|etimedout/i.test(message)
  );
}

/**
 * 解析面向前端 UI 展示的安全错误文案：
 * 优先使用服务端返回的非技术性业务消息，其次回退到通用网络错误、操作失败或未知错误的多语言文案。
 */
function resolveApiErrorMessage(
  details: SerializedApiError
): string {
  const payloadMessage = collectPayloadMessage(details.data);
  if (payloadMessage && !isTechnicalErrorMessage(payloadMessage)) {
    return payloadMessage;
  }

  const baseMessage = readMessageField(details.message);
  if (baseMessage) {
    if (isNetworkErrorMessage(baseMessage)) {
      return translateCommonError('networkError');
    }
    if (!isTechnicalErrorMessage(baseMessage)) {
      return baseMessage;
    }
  }

  const statusMessage = readMessageField(details.statusMessage);
  if (statusMessage && !isTechnicalErrorMessage(statusMessage)) {
    return statusMessage;
  }

  if (details.statusCode && details.statusCode >= 500) {
    return translateCommonError('operationFailed');
  }

  if (details.statusCode) {
    return translateCommonError('operationFailed');
  }

  if (
    (baseMessage && isNetworkErrorMessage(baseMessage)) ||
    (statusMessage && isNetworkErrorMessage(statusMessage))
  ) {
    return translateCommonError('networkError');
  }

  return translateCommonError('unknownError');
}

/** 将未知异常归一化为携带安全 message 与完整 HTTP/载荷元数据的 Error 实例 */
function normalizeApiError(error: unknown): Error {
  const details = serializeApiError(error);
  const message = resolveApiErrorMessage(details);
  if (error instanceof Error && error.message === message) {
    return error;
  }

  const candidate = error as ApiErrorCarrier;
  const normalized = new Error(message) as Error & ApiErrorCarrier;
  normalized.name = details.name ?? candidate?.name ?? 'ApiError';
  if (error instanceof Error && error.stack) {
    normalized.stack = error.stack;
  }
  normalized.statusCode = details.statusCode;
  normalized.statusMessage = details.statusMessage;
  normalized.data = details.data;
  normalized.response = candidate?.response;
  normalized.cause = error;
  normalized.originalMessage = details.message;
  return normalized;
}

/** 生成客户端请求追踪 ID（优先使用 Web Crypto UUID，降级使用时间戳+随机数） */
function createClientRequestId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }

  return `client_${Date.now()}_${Math.random()
    .toString(16)
    .slice(2)}`;
}

function queryPayload(
  options: Pick<ApiFetchOptions, 'query'>
): unknown {
  const candidate = options as { query?: unknown };
  return sanitizeLogPayload(candidate.query);
}

/** 判断日志字段名是否属于凭证、令牌或密码等敏感键 */
function isSensitiveLogKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return (
    normalized === 'token' ||
    normalized === 'access_token' ||
    normalized === 'refresh_token' ||
    normalized === 'authorization' ||
    normalized === 'password' ||
    normalized === 'new_password' ||
    normalized === 'confirm_password' ||
    normalized.endsWith('_token') ||
    normalized.endsWith('_secret') ||
    normalized.includes('password')
  );
}

/** 递归脱敏待打印日志对象，将敏感键的值统一替换为 `[redacted]` */
function sanitizeLogPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeLogPayload);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([key, item]) => [
          key,
          isSensitiveLogKey(key)
            ? '[redacted]'
            : sanitizeLogPayload(item)
        ]
      )
    );
  }

  return toSerializable(value);
}

function logApiRequest(
  payload: Record<string, unknown>
): void {
  console.info('[api:request]', payload);
}

function logApiResponse(
  payload: Record<string, unknown>
): void {
  console.info('[api:response]', payload);
}

function logApiError(
  payload: Record<string, unknown>
): void {
  console.error('[api:error]', payload);
}

/** 在已捕获或当前的 Nuxt 上下文中执行异步回调，防止跨 await 丢失 Pinia/Nuxt 实例绑定 */
async function runWithNuxtContext<T>(
  nuxtApp: NuxtAppContext,
  callback: () => Promise<T>
): Promise<T> {
  if (nuxtApp) {
    return await nuxtApp.runWithContext(callback);
  }

  const currentNuxtApp = tryUseNuxtApp();
  if (currentNuxtApp) {
    return await currentNuxtApp.runWithContext(callback);
  }

  return await callback();
}

/** 获取当前触发请求的 Vue 组件名称（用于诊断日志与链路追踪头） */
function getComponentName(): string | undefined {
  const inst = getCurrentInstance();
  const component = inst?.type as
    | ComponentDescriptor
    | undefined;
  return component?.name || component?.__name;
}

/** 从调用栈中提取首条非依赖库业务代码位置作为请求来源标识 */
function buildStackSource(): string {
  try {
    throw new Error('trace');
  } catch (error) {
    const stack =
      error instanceof Error ? error.stack || '' : '';
    const line = stack
      .split('\n')
      .find(
        item =>
          /https?:\/\//.test(item) &&
          !/node_modules|nuxt\//i.test(item)
      );
    return line ? line.trim() : '';
  }
}

/** 将 Headers / 元组数组 / 普通对象形态的请求头统一规整为键值字典 */
function headersToRecord(
  headers: ApiFetchHeaders | undefined
): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(
      headers.map(([key, value]) => [key, String(value)])
    );
  }

  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key,
      String(value)
    ])
  );
}

/** SSR 阶段透传客户端原始请求中的 cookie 与 authorization 头，确保服务端渲染鉴权一致 */
function getForwardedRequestHeaders(
  isServer: boolean
): Record<string, string> {
  if (!isServer) {
    return {};
  }

  try {
    return useRequestHeaders([
      'cookie',
      'authorization'
    ]) as Record<string, string>;
  } catch {
    return {};
  }
}

/** 将包含非 Latin-1 字符的头值编码为 `utf8:` 前缀的 URI 安全形式，避免 Fetch 报非法头值错误 */
function toSafeHeaderValue(value: string): string {
  try {
    if (/[^\x00-\xFF]/.test(value)) {
      return 'utf8:' + encodeURIComponent(value);
    }
    return value;
  } catch {
    return 'encoded-error';
  }
}

/** 对写入追踪头的 URL/路由路径中的敏感查询参数值执行脱敏替换 */
function sanitizeUrlLikeForHeader(value: string): string {
  return value.replace(
    /([?&](?:access_token|refresh_token|token|password|new_password|confirm_password|authorization|secret|client_secret|code)=)[^&#\s]*/gi,
    '$1[redacted]'
  );
}

function createClientDeviceFingerprint(): string {
  const randomUuid = globalThis.crypto?.randomUUID;
  if (typeof randomUuid === 'function') {
    return `fp_${randomUuid.call(globalThis.crypto)}`;
  }
  return `fp_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2)}`;
}

let fallbackDeviceFingerprint = '';

/** 生成浏览器端设备指纹并缓存于 localStorage；存储受限时降级至当前会话内存缓存 */
function getClientDeviceHeaders(
  isServer: boolean
): Record<string, string> {
  if (isServer || typeof window === 'undefined') {
    return {};
  }

  let fingerprint = fallbackDeviceFingerprint;
  if (!fingerprint) {
    try {
      fingerprint =
        window.localStorage.getItem(DEVICE_FINGERPRINT_KEY) || '';
      if (!fingerprint) {
        fingerprint = createClientDeviceFingerprint();
        window.localStorage.setItem(DEVICE_FINGERPRINT_KEY, fingerprint);
      }
    } catch {
      fingerprint ||= createClientDeviceFingerprint();
      fallbackDeviceFingerprint = fingerprint;
    }
  }

  const platform =
    typeof navigator === 'undefined' ? '' : navigator.platform;
  const userAgent =
    typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const deviceInfo = [platform, userAgent]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 200);

  return {
    'x-device-fingerprint': toSafeHeaderValue(fingerprint),
    'x-device-info': toSafeHeaderValue(deviceInfo || 'browser')
  };
}

/** 判断路径是否为刷新令牌相关端点，用于防止 401 刷新逻辑陷入递归死循环 */
function isRefreshPath(path: string): boolean {
  const normalizedPath = normalizeApiPath(path);
  return (
    normalizedPath.includes('/auth/refresh') ||
    normalizedPath.includes('/auth/tokens/current')
  );
}

/** 剥离查询参数与哈希，将相对或绝对接口路径规范化为纯 pathname */
function normalizeApiPath(path: string): string {
  try {
    return new URL(path, 'http://localhost').pathname;
  } catch {
    return path.split(/[?#]/, 1)[0] || path;
  }
}

/** 判断路径是否属于登录/注册/OTP/通行密钥/OAuth/2FA/重置密码等认证入口，401 时不应触发令牌刷新 */
function isAuthEntryPath(path: string): boolean {
  const normalizedPath = normalizeApiPath(path);
  return (
    normalizedPath === '/api/v2/auth/otp' ||
    normalizedPath === '/api/v2/auth/otp/verification' ||
    normalizedPath === '/api/v2/auth/registration' ||
    normalizedPath === '/api/v2/auth/tokens' ||
    normalizedPath.startsWith('/api/v2/auth/passkeys/authentication/') ||
    normalizedPath === '/api/v2/auth/passkeys/registration/verification' ||
    normalizedPath.startsWith('/api/v2/auth/oauth/github/login/flows') ||
    /^\/api\/v2\/users\/me\/oauth\/github\/flows\/[^/]+\/complete$/u.test(normalizedPath) ||
    normalizedPath === '/api/v2/auth/two-factor/challenges' ||
    /^\/api\/v2\/auth\/two-factor\/challenges\/[^/]+$/u.test(
      normalizedPath
    ) ||
    normalizedPath === '/api/v2/auth/password-reset'
  );
}

/** 检查异常是否对应 HTTP 401 未认证响应 */
function isUnauthorized(error: unknown): boolean {
  const candidate = error as FetchError | null | undefined;
  return candidate?.response?.status === 401 || candidate?.statusCode === 401;
}

/** 构造标准化 AbortError，用于认证会话切换或外部 AbortSignal 中断时中止在途请求 */
function cancelledRequest(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/** 在每个生命周期钩子执行前后校验请求活性，防止旧会话或已取消请求的回调污染当前状态 */
async function runGuardedHooks<TContext>(
  hooks: ((context: TContext) => unknown) | ReadonlyArray<(context: TContext) => unknown> | undefined,
  context: TContext,
  assertActive: () => void
): Promise<void> {
  assertActive();
  for (const hook of Array.isArray(hooks) ? hooks : hooks ? [hooks] : []) {
    assertActive();
    await hook(context);
    assertActive();
  }
}

/**
 * NekoTribe 核心 API 请求函数：
 * - 自动绑定认证队列版本号（authRevision），登录态切换时即时中止过期请求；
 * - 注入链路追踪、设备指纹与 SSR 凭证转发头，并记录未读状态访问；
 * - 在客户端遭遇可恢复 401 时，统一刷新令牌并最多重放一次原请求（排除认证入口、敏感校验与媒体上传 POST）；
 * - 统一脱敏日志并抛出经过用户文案归一化的 Error。
 */
export const apiFetch = async <T, R extends 'json' | 'blob' | 'stream' = 'json'>(
  path: string,
  options: ApiFetchOptions<R> = {}
): Promise<MappedResponseType<R, T>> => {
  // 捕获发起请求时的认证修订号与未读访问观测器，后续所有阶段都以此校验请求是否已被新会话取代
  const nuxtApp = tryUseNuxtApp();
  const authQueue = nuxtApp ? authQueueFor(nuxtApp) : null;
  const authRevision = authQueue?.revision;
  const observeAccess = nuxtApp && captureUnreadAccess(nuxtApp, path, options.method ?? 'GET');
  const assertActiveRequest = (): void => {
    if (authQueue && authQueue.revision !== authRevision) {
      throw cancelledRequest('Authentication action superseded');
    }
    if (options.signal?.aborted) {
      throw cancelledRequest('Request aborted');
    }
  };
  const isServer = typeof window === 'undefined';
  const requestId = createClientRequestId();
  const startAt = Date.now();
  const route = (() => {
    try {
      return useRoute();
    } catch {
      return undefined;
    }
  })();

  // 采集当前路由、组件、调用栈与平台标识，注入脱敏后的链路追踪请求头
  const traceHeaders: Record<string, string> = {};
  if (route?.fullPath) {
    traceHeaders['x-client-route'] = toSafeHeaderValue(
      sanitizeUrlLikeForHeader(String(route.fullPath))
    );
  }
  const componentName = getComponentName();
  if (componentName) {
    traceHeaders['x-client-component'] = toSafeHeaderValue(
      componentName
    );
  }
  const stackSource = buildStackSource();
  if (stackSource) {
    traceHeaders['x-client-source'] = toSafeHeaderValue(
      sanitizeUrlLikeForHeader(stackSource)
    );
  }
  if (!isServer && typeof location !== 'undefined') {
    traceHeaders['x-client-referer'] = toSafeHeaderValue(
      sanitizeUrlLikeForHeader(String(location.href))
    );
  }
  traceHeaders['x-client-platform'] = isServer
    ? 'server'
    : 'client';
  traceHeaders['x-request-id'] = requestId;

  const mergedOptions: ApiFetchOptions<R> = {
    baseURL: resolveApiRequestBase(nuxtApp?.$config, isServer),
    credentials: 'include',
    ...options,
    // Authentication recovery below owns the only replay of this request.
    retry: 0,
    headers: withJsonAccept({
      ...getForwardedRequestHeaders(isServer),
      ...traceHeaders,
      ...getClientDeviceHeaders(isServer),
      ...headersToRecord(options.headers)
    }),
    onRequest: context => runGuardedHooks(options.onRequest, context, assertActiveRequest),
    onRequestError: context => runGuardedHooks(options.onRequestError, context, assertActiveRequest),
    onResponse: context => {
      assertActiveRequest();
      observeAccess?.(context.response.status);
      return runGuardedHooks(options.onResponse, context, assertActiveRequest);
    },
    onResponseError: context => runGuardedHooks(options.onResponseError, context, assertActiveRequest)
  };

  // 链接预览接口的查询参数可能含隐私外链，日志中强制整段脱敏
  const requestLogPayload = {
    requestId,
    method: String(options.method ?? 'GET'),
    path,
    query: normalizeApiPath(path) === '/api/v2/links/preview' ? '[redacted]' : queryPayload(options),
    route: route?.fullPath ?? null,
    component: componentName ?? null,
    platform: isServer ? 'server' : 'client'
  };
  const errorForLog = (error: unknown) => {
    const details = serializeApiError(error);
    return requestLogPayload.query === '[redacted]' ? { statusCode: details.statusCode } : details;
  };

  logApiRequest(requestLogPayload);

  try {
    assertActiveRequest();
    const response = await ($fetch as $Fetch)<T, R>(path, mergedOptions);
    assertActiveRequest();
    logApiResponse({
      ...requestLogPayload,
      durationMs: Date.now() - startAt,
      retried: false
    });
    return response;
  } catch (error) {
    assertActiveRequest();
    // 仅在浏览器端对非认证入口、非刷新端点、非 OTP/2FA/销户校验的 401 执行单次刷新与重放
    if (
      // Only the browser can receive the rotated session cookies from this fetch.
      !isServer && nuxtApp && isUnauthorized(error) &&
      !isRefreshPath(path) &&
      !isAuthEntryPath(path) &&
      // An incorrect OTP is also 401; never refresh/replay this mutation.
      !(normalizeApiPath(path) === '/api/v2/users/me/email' ||
        ['/api/v2/users/me/two-factor','/api/v2/users/me/two-factor/setup','/api/v2/users/me/two-factor/confirm'].includes(normalizeApiPath(path)) ||
        (normalizeApiPath(path) === '/api/v2/users/me' && String(options.method ?? 'GET').toUpperCase() === 'DELETE'))
    ) {
      let preferenceStore: ReturnType<typeof import('~/stores/user')['usePreferenceStore']> | undefined;
      let retried = false;
      try {
        // Import before entering the captured context: an await can leave it.
        const { usePreferenceStore } = await import('~/stores/user');
        await runWithNuxtContext(
          nuxtApp,
          async (): Promise<void> => {
            assertActiveRequest();
            preferenceStore = usePreferenceStore();
            await preferenceStore.refreshAccessToken();
          }
        );
        assertActiveRequest();
        // 媒体上传 POST 请求体可能已被消费或具有非幂等副作用，刷新令牌后不自动重放，由调用方提示重传
        if (String(options.method ?? 'GET').toUpperCase() === 'POST' &&
            ['/api/v2/media', '/api/v2/media/private'].includes(normalizeApiPath(path))) {
          throw error;
        }
        retried = true;
        const response = await ($fetch as $Fetch)<T, R>(path, mergedOptions);
        assertActiveRequest();
        logApiResponse({
          ...requestLogPayload,
          durationMs: Date.now() - startAt,
          retried: true
        });
        return response;
      } catch (retryError) {
        assertActiveRequest();
        // 令牌刷新后重放仍然返回 401，说明会话已彻底失效，主动清理本地认证状态
        if (retried && isUnauthorized(retryError)) {
          nuxtApp.runWithContext(() => preferenceStore?.clearAuthState());
        }
        logApiError({
          ...requestLogPayload,
          durationMs: Date.now() - startAt,
          phase: 'refresh-retry',
          error: errorForLog(retryError)
        });
        throw normalizeApiError(retryError);
      }
    }

    logApiError({
      ...requestLogPayload,
      durationMs: Date.now() - startAt,
      phase: 'request',
      error: errorForLog(error)
    });
    throw normalizeApiError(error);
  }
};
