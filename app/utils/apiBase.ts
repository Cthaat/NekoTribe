/**
 * 运行时 API、静态存储及 WebSocket 实时端点地址解析工具。
 * 负责读取 Nuxt 运行时配置并处理 SSR 服务端直连基址校验、对象存储基址覆盖、以及浏览器访问场景下的
 * WebSocket 端点三级降级（显式 `wsUrl` -> 由 `apiBase` 派生 `/_ws` -> 同源 `/_ws`）、本地主机剔除与 HTTPS→WSS 协议升级。
 */

/** Nuxt `runtimeConfig.public` 中与后端通信相关的公开端点配置子集。 */
interface PublicEndpointConfig {
  apiBase?: unknown;
  wsUrl?: unknown;
  storageBase?: unknown;
}

/** 安全读取 Nuxt 公开运行时配置；在单测或无 Nuxt 上下文环境中静默回退为空对象。 */
function readEndpointConfig(): PublicEndpointConfig {
  try {
    return useRuntimeConfig().public;
  } catch {
    return {};
  }
}

/** 解析并规范化公开 API 基址，去除首尾空白及末尾多余斜杠。 */
export function resolveApiBaseUrl(config = readEndpointConfig()): string {
  return String(config.apiBase ?? '').trim().replace(/\/+$/, '');
}

/**
 * 按运行环境解析实际 HTTP 请求基址：
 * - 服务端（SSR）优先采用内网直连地址 `apiServerBase`，并强制校验其为无凭证/无查询/无片段/非零端口的绝对 HTTP(S) URL；
 * - 客户端或未配置 `apiServerBase` 时回退到公开 `apiBase`。
 */
export function resolveApiRequestBase(
  config: { public: PublicEndpointConfig; apiServerBase?: string } | undefined,
  isServer: boolean
): string {
  const address = isServer ? config?.apiServerBase?.trim() : undefined;
  if (!address) return resolveApiBaseUrl(config?.public);

  // 严格校验 SSR 服务端基址，防止非法协议、内嵌账密、路径注入或无效 0 端口导致 SSRF/请求异常。
  const authority = /^https?:\/\/([^/]+)(?:\/|$)/i.exec(address)?.[1];
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!authority || authority.includes('@') || /[?#\\\s]/.test(address) ||
      !url || url.port === '0') {
    throw new Error('NUXT_API_SERVER_BASE must be an absolute HTTP(S) base URL without credentials, query or fragment.');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/**
 * 将相对存储路径拼接到存储基址。
 * 若配置了合法的无凭证/无查询/无片段 HTTP(S) `storageBase` 则优先使用；否则回退至 `apiBase`；均为空时原样返回 `path`。
 */
export function joinStorageBaseUrl(path: string, config = readEndpointConfig()): string {
  const override = String(config.storageBase ?? '').trim();
  let base = resolveApiBaseUrl(config);
  if (override) {
    try {
      const url = new URL(override);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
          !url.search && !url.hash) {
        base = url.origin + url.pathname.replace(/\/+$/, '');
      }
    } catch {
      // Keep the API base for an invalid storage override.
    }
  }
  if (!base) return path;
  const trimmedPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${trimmedPath}`;
}

/** 获取当前浏览器 origin；在 SSR/无 DOM 环境下以 `http://localhost` 作为 URL 相对解析基准。 */
function browserOrigin(): string {
  if (typeof window === 'undefined') return 'http://localhost';
  return window.location.origin;
}

/** 将 HTTP(S) 协议映射为对应的 WebSocket 协议（`ws:` / `wss:`）。 */
function toWsProtocol(protocol: string): string {
  if (protocol === 'http:') return 'ws:';
  if (protocol === 'https:') return 'wss:';
  return protocol;
}

/** 基于当前 origin 容错解析绝对或相对 URL，非法地址返回 null。 */
function parseAbsoluteUrl(value: string): URL | null {
  try {
    return new URL(value, browserOrigin());
  } catch {
    return null;
  }
}

/** 判断主机名是否仅限本机回环或通配监听地址（如 localhost、127.x、0.0.0.0、::、::1）。 */
function isLocalOnlyHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return (
    !normalized ||
    normalized === 'localhost' ||
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('127.')
  );
}

/** `resolveRealtimeUrl` 的可选上下文参数，支持显式注入运行时配置及浏览器主机/协议以便测试或自定义。 */
export interface ResolveRealtimeUrlOptions {
  config?: PublicEndpointConfig;
  // Browser hostname when called from client; used to detect a local-only
  // configured URL that would not be reachable from a remote browser.
  browserHostname?: string;
  // Browser protocol ('http:' or 'https:') used to upgrade ws → wss when
  // the page is HTTPS but the configured URL is ws.
  browserProtocol?: string;
}

/**
 * 规范化显式配置的 `wsUrl`：拒绝带账密/hash 的非法地址，将 http(s) 转为 ws(s)，
 * 并在远端浏览器访问时放弃仅本机可达的 URL、重写 0.0.0.0/:: 通配主机、以及在 HTTPS 页面下自动升级为 wss。
 */
function normalizeRealtimeFromExplicit(
  configured: string,
  options: ResolveRealtimeUrlOptions
): string | null {
  if (!configured) return null;

  const url = parseAbsoluteUrl(configured);
  if (!url || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
      url.username || url.password || url.hash) return null;

  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';

  const browserHostname = options.browserHostname ?? '';
  const browserProtocol = options.browserProtocol ?? '';
  const configuredIsLocal = isLocalOnlyHostname(url.hostname);
  const browserIsLocal = isLocalOnlyHostname(browserHostname);

  // 远端浏览器无法访问容器/宿主机本机回环地址，直接放弃该显式配置以触发同源降级。
  if (configuredIsLocal && browserHostname && !browserIsLocal) {
    return null;
  }

  // 通配监听地址（0.0.0.0 / ::）无法直接作为客户端连接目标，替换为当前可访问主机或 localhost。
  if (['0.0.0.0', '::', '[::]'].includes(url.hostname)) {
    if (browserHostname && !browserIsLocal) {
      url.hostname = browserHostname;
    } else {
      url.hostname = 'localhost';
    }
  }

  // HTTPS 页面中发起明文 ws 连接会被浏览器混合内容策略拦截，强制升级为 wss。
  if (browserProtocol === 'https:' && url.protocol === 'ws:') {
    url.protocol = 'wss:';
  }

  return url.toString();
}

/**
 * 由公开 `apiBase` 派生实时 WebSocket 地址（追加 `/_ws` 后缀），应用与显式 `wsUrl` 相同的本机保护与 wss 升级规则。
 */
function normalizeRealtimeFromApiBase(
  apiBase: string,
  options: ResolveRealtimeUrlOptions
): string | null {
  if (!apiBase) return null;

  const url = parseAbsoluteUrl(apiBase);
  if (!url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) return null;

  url.protocol = toWsProtocol(url.protocol);

  const browserHostname = options.browserHostname ?? '';
  const browserProtocol = options.browserProtocol ?? '';
  const configuredIsLocal = isLocalOnlyHostname(url.hostname);
  const browserIsLocal = isLocalOnlyHostname(browserHostname);

  if (configuredIsLocal && browserHostname && !browserIsLocal) {
    return null;
  }

  if (['0.0.0.0', '::', '[::]'].includes(url.hostname)) {
    if (browserHostname && !browserIsLocal) {
      url.hostname = browserHostname;
    } else {
      url.hostname = 'localhost';
    }
  }

  if (browserProtocol === 'https:' && url.protocol === 'ws:') {
    url.protocol = 'wss:';
  }

  const trimmedPath = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${trimmedPath}/_ws`;
}

/** 构造与当前浏览器页面同源的 WebSocket 端点（`ws(s)://<host>/_ws`）；无 window 时返回 null。 */
function sameOriginRealtimeUrl(
  options: ResolveRealtimeUrlOptions
): string | null {
  if (typeof window === 'undefined') return null;
  const protocol =
    (options.browserProtocol ?? window.location.protocol) ===
    'https:'
      ? 'wss:'
      : 'ws:';
  return `${protocol}//${window.location.host}/_ws`;
}

/**
 * 按优先级解析最终的实时 WebSocket 连接地址：
 * 1. 显式配置的 `public.wsUrl`；
 * 2. 由 `public.apiBase` 派生的 `/_ws`；
 * 3. 与当前页面同源的 `/_ws`（SSR 兜底返回相对路径 `'/_ws'`）。
 */
export function resolveRealtimeUrl(
  options: ResolveRealtimeUrlOptions = {}
): string {
  const browserHostname =
    options.browserHostname ??
    (typeof window === 'undefined' ? '' : window.location.hostname);
  const browserProtocol =
    options.browserProtocol ??
    (typeof window === 'undefined' ? '' : window.location.protocol);
  const ctx: ResolveRealtimeUrlOptions = {
    browserHostname,
    browserProtocol
  };

  const config = options.config ?? readEndpointConfig();
  const explicit = normalizeRealtimeFromExplicit(String(config.wsUrl ?? '').trim(), ctx);
  if (explicit) return explicit;

  const derived = normalizeRealtimeFromApiBase(resolveApiBaseUrl(config), ctx);
  if (derived) return derived;

  return sameOriginRealtimeUrl(ctx) ?? '/_ws';
}
