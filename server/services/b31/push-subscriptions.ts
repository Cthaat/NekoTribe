/**
 * B3.1 Web Push 推送订阅校验与存储服务：
 * 对推送端点执行防 SSRF 的 HTTPS/443/公网 FQDN 严格校验，验证未压缩 P-256 公钥与 16 字节认证密钥，
 * 并维护按用户隔离、最多 10 条订阅的幂等注册与解绑能力。
 */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { b31NotFound as v2NotFound, b31Unprocessable as v2Unprocessable } from './errors';

/** 单个用户允许绑定的最大 Web Push 设备订阅数。 */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
/** Push endpoint URL 最大允许字节数。 */
export const MAX_PUSH_ENDPOINT_BYTES = 2048;

/** SSRF 策略禁止的内网、回环及洋葱路由顶级域名后缀。 */
const BLOCKED_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'onion'];
/** 无填充 Base64URL 字符集正则。 */
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
/** 单段合法 DNS 主机标签正则（1~63 位字母数字，中间允许连字符）。 */
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** 经校验的 Web Push 加密密钥对（无填充 Base64URL 编码）。 */
export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

/** 订阅注册接口的原始入参结构。 */
export interface PushSubscriptionInput {
  endpoint: unknown;
  keys?: unknown;
  userAgent?: unknown;
}

/** 对外暴露的安全订阅记录（不包含加密密钥 `p256dh` 与 `auth`）。 */
export interface PushSubscriptionRecord {
  id: string;
  userId: number;
  endpoint: string;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

/** 内部持有的完整订阅记录，包含 Web Push 加密所需密钥材料。 */
interface StoredPushSubscription extends PushSubscriptionRecord {
  p256dh: string;
  auth: string;
}

/** 校验主机名是否为合法的多段公网 FQDN，拦截单标签主机名与保留内网后缀。 */
function isPublicFqdn(host: string): boolean {
  const clean = host.replace(/\.$/, '').toLowerCase();
  if (!clean || clean.length > 253 || !clean.includes('.')) return false;
  if (BLOCKED_SUFFIXES.some(s => clean === s || clean.endsWith(`.${s}`))) return false;
  return clean.split('.').every(label => DNS_LABEL_RE.test(label));
}

/**
 * 校验并规范化 Web Push endpoint URL：
 * 仅允许默认 443 端口的纯 HTTPS 公网域名，拒绝控制字符、反斜杠、内嵌凭据、百分号编码 authority 与裸 IP，
 * 并清除 URL fragment 避免同一端点因锚点差异重复登记。
 */
export function validatePushEndpoint(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_PUSH_ENDPOINT_BYTES) {
    v2Unprocessable('Push endpoint 无效或过长');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/u.test(raw)) v2Unprocessable('Push endpoint 包含非法字符');
  // 预检原始 authority：阻断 `%` 混淆编码、`@` 凭据注入以及空端口尾冒号。
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (!authority || /[@%]/.test(authority) || authority.endsWith(':')) {
    v2Unprocessable('Push endpoint 仅支持安全 HTTPS 域名');
  }
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    v2Unprocessable('Push endpoint 必须为 HTTPS 且禁止内嵌凭据');
  }
  if (url.port && url.port !== '443') {
    v2Unprocessable('Push endpoint 仅允许默认 443 端口');
  }
  // 剥离 IPv6 字面量方括号后再执行 `isIP` 与公网 FQDN 检查，杜绝 IPv4/IPv6 绕过。
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 || !isPublicFqdn(host)) {
    v2Unprocessable('Push endpoint 主机受 SSRF 策略禁止');
  }
  url.hash = '';
  return url.href;
}

/** 将无填充 Base64URL 字符串补齐填充位并解码为原始字节缓冲区。 */
function decodeBase64UrlStrict(raw: unknown, label: string): Buffer {
  if (typeof raw !== 'string' || !B64URL_RE.test(raw)) {
    v2Unprocessable(`${label} 必须为无填充 Base64URL`);
  }
  const pad = '='.repeat((4 - (raw.length % 4)) % 4);
  return Buffer.from(raw.replaceAll('-', '+').replaceAll('_', '/') + pad, 'base64');
}

/**
 * 校验 Web Push `keys` 对象：
 * `p256dh` 解码后必须为 65 字节未压缩 P-256 点（首字节 `0x04`），`auth` 必须为 16 字节随机鉴权秘密。
 */
export function validatePushKeys(raw: unknown): PushSubscriptionKeys {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    v2Unprocessable('Push keys 缺失');
  }
  const obj = raw as Record<string, unknown>;
  const p256dhBuf = decodeBase64UrlStrict(obj.p256dh, 'keys.p256dh');
  if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) {
    v2Unprocessable('keys.p256dh 必须为 65 字节未压缩 P-256 公钥');
  }
  const authBuf = decodeBase64UrlStrict(obj.auth, 'keys.auth');
  if (authBuf.length !== 16) {
    v2Unprocessable('keys.auth 必须为 16 字节');
  }
  return { p256dh: obj.p256dh as string, auth: obj.auth as string };
}

/** 清理 User-Agent 中的 CR/LF（防日志注入）并截断至 256 字符。 */
function normalizeUserAgent(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n]/g, ' ').trim().slice(0, 256);
}

/** 剥离加密密钥材料，构造对外返回的安全订阅视图。 */
function toPublicRecord(item: StoredPushSubscription): PushSubscriptionRecord {
  return {
    id: item.id,
    userId: item.userId,
    endpoint: item.endpoint,
    userAgent: item.userAgent,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  };
}

/** 创建 Web Push 订阅内存存储实例，支持列表查询、按端点幂等写入及归属权删除。 */
export function createPushSubscriptionStore() {
  const byId = new Map<string, StoredPushSubscription>();

  /** 列出指定用户的所有推送订阅（按创建时间升序）。 */
  function list(userId: number): PushSubscriptionRecord[] {
    return Array.from(byId.values())
      .filter(row => row.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(toPublicRecord);
  }

  /**
   * 幂等创建或更新用户的推送订阅：
   * 若同一用户已存在相同规范化 `endpoint`，则原地轮换密钥并更新时间，不额外占用订阅配额；
   * 否则检查单用户 10 条配额上限后分配新订阅 ID。
   */
  function upsert(userId: number, input: PushSubscriptionInput, now = new Date()): PushSubscriptionRecord {
    const endpoint = validatePushEndpoint(input.endpoint);
    const keys = validatePushKeys(input.keys);
    const userAgent = normalizeUserAgent(input.userAgent);
    const stamp = now.toISOString();

    const existing = Array.from(byId.values()).find(
      row => row.userId === userId && row.endpoint === endpoint
    );
    if (existing) {
      existing.p256dh = keys.p256dh;
      existing.auth = keys.auth;
      if (userAgent) existing.userAgent = userAgent;
      existing.updatedAt = stamp;
      return toPublicRecord(existing);
    }

    const userCount = Array.from(byId.values()).filter(row => row.userId === userId).length;
    if (userCount >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
      v2Unprocessable(`单个用户最多绑定 ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} 个 Push 订阅`);
    }

    const created: StoredPushSubscription = {
      id: randomUUID().replaceAll('-', ''),
      userId,
      endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      userAgent,
      createdAt: stamp,
      updatedAt: stamp
    };
    byId.set(created.id, created);
    return toPublicRecord(created);
  }

  /** 按 ID 删除推送订阅；非本人订阅统一返回 404 避免暴露他人订阅存在性。 */
  function remove(userId: number, id: string): { deleted: true; id: string } {
    const existing = byId.get(id);
    if (!existing || existing.userId !== userId) {
      v2NotFound('Push 订阅不存在');
    }
    byId.delete(id);
    return { deleted: true, id };
  }

  return { list, upsert, remove };
}

/** 默认进程级单例 Web Push 订阅存储，供 B3.1 推送路由共用。 */
export const defaultPushSubscriptionStore = createPushSubscriptionStore();
