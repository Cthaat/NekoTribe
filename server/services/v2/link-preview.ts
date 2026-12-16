/**
 * 外部链接预览（Link Preview）安全抓取与缓存服务模块。
 * 核心职责：校验 URL 合法性、通过多层 SSRF 防护（禁用内网/保留 CIDR、强制公网 IPv6 前缀、
 * 主机后缀黑名单、逐跳 DNS 解析校验并绑定目标 IP 防 DNS Rebinding）抓取 HTML 元数据，
 * 并在 Redis 可用时提供带超时的缓存读写与可观测性打点。
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Parser } from 'htmlparser2';
import policy from '../../../specifications/requirements/link-preview.json';
import { observeCacheRead } from '../../utils/observability';
import { getRedisClient } from '../../utils/redis';
import { v2BadRequest } from '../../utils/v2';

/** 提取并规范化后的链接预览摘要结构。 */
interface LinkPreview {
  url: string;
  title: string;
  description: string;
  site_name: string;
}

/** DNS 解析出的目标 IP 地址及地址族（4 表示 IPv4，6 表示 IPv6）。 */
interface ResolvedAddress {
  address: string;
  family: number;
}

/** 链接预览缓存后端抽象（默认由 Redis 客户端提供）。 */
interface PreviewCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
}

/** 单跳 HTTP 响应解析结果：重定向目标、HTML 正文或不可预览（null）。 */
type PreviewHop = { location: string } | { html: string } | null;

// 根据策略配置初始化私网/回环/保留段黑名单，用于拦截 SSRF 目标。
const denied = new BlockList();
for (const cidr of policy.blocked_cidrs) {
  const [ip, bits] = cidr.split('/') as [string, string];
  denied.addSubnet(ip, Number(bits), isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}
// IPv6 白名单前缀（默认仅放行全球单播 2000::/3 且不在黑名单内的地址）。
const globalV6 = new BlockList();
const [v6Network, v6Bits] = policy.ipv6_public_prefix.split('/') as [string, string];
globalV6.addSubnet(v6Network, Number(v6Bits), 'ipv6');

// 允许跟随的 HTTP 重定向状态码集合。
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/** 提取去掉 IPv6 方括号后的规范主机名。 */
function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/** 校验目标 IP 是否属于可公开路由的公网地址，阻止访问内网、回环、链路本地及保留网段。 */
function isPublicAddress(address: string, family: number): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return !denied.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !denied.check(address, 'ipv6');
}

/** 校验域名标签符合 DNS 语法且不命中策略禁止的内网后缀（如 `.local`、`.internal` 等）。 */
function isPublicHostname(host: string): boolean {
  const name = host.replace(/\.$/, '');
  return name.length <= 253 &&
    name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) &&
    !policy.blocked_host_suffixes.some(suffix => name === suffix || name.endsWith(`.${suffix}`));
}

/**
 * 严格校验并标准化待抓取或重定向的目标 URL。
 * 拒绝控制字符/反斜杠、非 http(s) 协议、嵌入认证信息、非默认端口、编码混淆主机以及非常规 IPv4 字面量（如八进制/十进制整数 IP）。
 */
function validatedUrl(raw: unknown, base?: URL): URL {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > policy.max_url_bytes) return v2BadRequest();
  // URL parsing can silently normalize these characters before the destination is checked.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/u.test(raw)) return v2BadRequest();
  const rawScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  const authority = /^(?:https?:)?\/\/([^/?#]*)/i.exec(raw)?.[1];
  // 顶层输入必须含显式协议；带有协议或协议相对前缀时 authority 不得为空或含 `@`/`%`/空端口后缀。
  if ((!base && !rawScheme) || ((rawScheme || raw.startsWith('//')) && !authority) ||
      (authority && (/[@%]/.test(authority) || authority.endsWith(':')))) {
    return v2BadRequest();
  }
  const url = URL.parse(raw, base);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.port) {
    return v2BadRequest();
  }
  // 剥离 fragment 以便缓存键归一并复核标准化后的总字节长度。
  url.hash = '';
  if (Buffer.byteLength(url.href) > policy.max_url_bytes) return v2BadRequest();

  const host = hostname(url);
  const family = isIP(host);
  // 额外比对 authority 中的原始主机与解析后的标准 IPv4，封堵十进制/十六进制等非标准 IPv4 绕过形式。
  if ((!family && !isPublicHostname(host)) || (family && !isPublicAddress(host, family)) ||
      (family === 4 && authority && authority.split(':')[0] !== host)) return v2BadRequest();
  return url;
}

/** 在给定 `AbortSignal` 截止时间内等待 Promise，超时或异常时统一静默降级为 `null`。 */
async function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return null;
  }
  let abort: () => void;
  const elapsed = new Promise<null>(resolve => {
    abort = () => resolve(null);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([promise.catch(() => null), elapsed]);
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

/** 折叠空白与控制字符，并按 Unicode 码点安全截断元数据字段长度。 */
function normalizeMetadata(value: string, limit: number): string {
  return Array.from(value.replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, limit).join('');
}

/**
 * 流式解析 HTML 文档，按优先顺序提取 `og:title` / `<title>`、`og:description` / `description` 与 `og:site_name`。
 * 若标题和描述均为空则返回 `null` 表示无有效预览信息。
 */
function parsePreview(url: URL, html: string): LinkPreview | null {
  const metadata = new Map<string, string>();
  const metadataKeys = new Set(['og:title', 'og:description', 'description', 'og:site_name']);
  let pageTitle = '';
  let inTitle = false;
  new Parser({
    onopentag(name, attributes) {
      if (name === 'title' && !pageTitle) inTitle = true;
      if (name !== 'meta') return;
      const key = (attributes.property || attributes.name || '').trim().toLowerCase();
      const value = attributes.content?.trim();
      if (metadataKeys.has(key) && value && !metadata.has(key)) metadata.set(key, value);
    },
    ontext(text) { if (inTitle) pageTitle += text; },
    onclosetag(name) { if (name === 'title') inTitle = false; },
  }).end(html);
  const title = metadata.get('og:title') || pageTitle;
  const site = hostname(url);
  const description = normalizeMetadata(metadata.get('og:description') || metadata.get('description') || '', policy.description_chars);
  if (!title.trim() && !description) return null;
  return {
    url: url.href,
    title: normalizeMetadata(title, policy.title_chars) || normalizeMetadata(site, policy.title_chars),
    description,
    site_name: normalizeMetadata(metadata.get('og:site_name') || site, policy.site_name_chars),
  };
}

/**
 * 读取单跳 HTTP 响应：识别重定向头，否则仅接受未压缩的 2xx HTML/XHTML 文档，
 * 并在流式读取时强制执行 `max_body_bytes` 上限防内存耗尽；结束时销毁响应流释放套接字。
 */
async function readHop(response: IncomingMessage): Promise<PreviewHop> {
  try {
    const status = response.statusCode ?? 0;
    if (redirectStatuses.has(status) && response.headers.location) {
      return { location: response.headers.location };
    }
    const type = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    const encoding = response.headers['content-encoding']?.trim().toLowerCase();
    // 禁止 gzip/br 等压缩响应，避免压缩炸弹绕过字节上限校验。
    if (status < 200 || status > 299 || (type !== 'text/html' && type !== 'application/xhtml+xml') ||
        (encoding && encoding !== 'identity') || Number(response.headers['content-length']) > policy.max_body_bytes) {
      return null;
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > policy.max_body_bytes) return null;
      chunks.push(chunk);
    }
    return { html: Buffer.concat(chunks, bytes).toString('utf8') };
  } finally {
    response.destroy();
  }
}

/**
 * 发起单跳 HTTP(S) 抓取请求。
 * 通过自定义 `lookup` 将连接强绑定到已校验的公网 `target.address`，并禁用连接池与 Happy Eyeballs 自动选族，彻底防范 DNS Rebinding。
 */
function requestHop(url: URL, target: ResolvedAddress, signal: AbortSignal): Promise<PreviewHop> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      agent: false,
      autoSelectFamily: false,
      family: target.family,
      lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
      signal,
      headers: { Accept: 'text/html, application/xhtml+xml', 'Accept-Encoding': 'identity' },
    };
    const outgoing = request(url, options, response => { void readHop(response).then(resolve, reject); });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

/**
 * 工厂函数：创建可注入 DNS 解析、单跳抓取与缓存实现的链接预览服务（便于单元测试）。
 * 执行流程：URL 校验 -> Redis 缓存命中检查 -> 在总超时预算内逐跳解析并验证所有返回 IP 均为公网 -> 解析 HTML 并回填缓存。
 */
export function createLinkPreviewService({
  resolve = (host: string) => lookup(host, { all: true }),
  fetchHop = requestHop,
  cache = () => {
    const redis = getRedisClient();
    return redis?.status === 'ready' ? redis : null;
  },
}: {
  resolve?: (host: string) => Promise<ResolvedAddress[]>;
  fetchHop?: typeof requestHop;
  cache?: () => PreviewCache | null;
} = {}) {
  return async function previewLink(raw: unknown): Promise<LinkPreview | null> {
    let url = validatedUrl(raw);
    const key = policy.cache_prefix + createHash('sha256').update(url.href).digest('hex');
    const cached = cache();
    if (cached) {
      // 缓存读设置独立短超时，Redis 抖动时记为 degraded 并回源抓取，避免拖垮接口。
      const read = await withDeadline(cached.get(key).then(raw => ({ raw })), AbortSignal.timeout(policy.cache_timeout_ms));
      if (read?.raw) {
        try {
          const entry = JSON.parse(read.raw) as LinkPreview | null;
          // 复核缓存条目的字段类型及目标 URL 策略合法性，防止历史/被污染缓存绕过当前安全规则。
          if (entry && typeof entry.title === 'string' && typeof entry.description === 'string' &&
              typeof entry.site_name === 'string' && validatedUrl(entry.url).href === entry.url) {
            observeCacheRead('hit');
            return entry;
          }
        } catch { /* Replace an invalid entry on success. */ }
      }
      observeCacheRead(read ? 'miss' : 'degraded');
    } else observeCacheRead('degraded');

    // 全链路共享统一超时信号，限制最大重定向跳数并在每一跳重新校验 DNS 解析结果。
    const signal = AbortSignal.timeout(policy.timeout_ms);
    for (let hop = 0; hop <= policy.max_redirects && !signal.aborted; hop++) {
      const host = hostname(url);
      const literal = isIP(host);
      const addresses = literal ? [{ address: host, family: literal }]
        : await withDeadline(resolve(host), signal);
      if (!addresses?.length || signal.aborted) return null;
      // 只要域名解析出的任一 A/AAAA 记录落入非公网网段即整体拒绝，阻止多记录混配绕过。
      if (addresses.some(({ address, family }) => !isPublicAddress(address, family))) return v2BadRequest();
      const target = addresses[0]!;
      const result = await withDeadline(fetchHop(url, target, signal), signal);
      if (!result || signal.aborted) return null;
      if ('location' in result) {
        // 对相对/绝对重定向 Location 重新执行完整 URL 安全校验后继续下一跳。
        url = validatedUrl(result.location, url);
        continue;
      }
      const preview = parsePreview(url, result.html);
      if (preview && cached) {
        await withDeadline(cached.set(key, JSON.stringify(preview), 'EX', policy.cache_ttl_seconds),
          AbortSignal.timeout(policy.cache_timeout_ms));
      }
      return preview;
    }
    return null;
  };
}

/** 默认生产环境链接预览服务单例。 */
export const previewLink = createLinkPreviewService();
