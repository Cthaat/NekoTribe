import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { b31NotFound as v2NotFound, b31Unprocessable as v2Unprocessable } from './errors';

export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
export const MAX_PUSH_ENDPOINT_BYTES = 2048;

const BLOCKED_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'onion'];
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export type PushPlatform = 'web_push' | 'fcm' | 'apns';

export interface PushSubscriptionInput {
  platform?: unknown;
  deviceToken?: unknown;
  endpoint?: unknown;
  keys?: unknown;
  userAgent?: unknown;
}

export interface PushSubscriptionRecord {
  id: string;
  userId: number;
  platform: PushPlatform;
  hasDeviceToken?: boolean;
  endpoint: string;
  endpointHash: string | null;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

interface StoredPushSubscription extends Omit<PushSubscriptionRecord, 'endpointHash'> {
  deviceToken: string | null;
  p256dh: string;
  auth: string;
}

function isPublicFqdn(host: string): boolean {
  const clean = host.replace(/\.$/, '').toLowerCase();
  if (!clean || clean.length > 253 || !clean.includes('.')) return false;
  if (BLOCKED_SUFFIXES.some(s => clean === s || clean.endsWith(`.${s}`))) return false;
  return clean.split('.').every(label => DNS_LABEL_RE.test(label));
}

export function validatePushEndpoint(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_PUSH_ENDPOINT_BYTES) {
    v2Unprocessable('Push endpoint 无效或过长');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/u.test(raw)) v2Unprocessable('Push endpoint 包含非法字符');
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
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 || !isPublicFqdn(host)) {
    v2Unprocessable('Push endpoint 主机受 SSRF 策略禁止');
  }
  url.hostname = host.replace(/\.$/, '');
  url.hash = '';
  if (Buffer.byteLength(url.href) > MAX_PUSH_ENDPOINT_BYTES) v2Unprocessable('Push endpoint 过长');
  return url.href;
}

function decodeBase64UrlStrict(raw: unknown, label: string): Buffer {
  if (typeof raw !== 'string' || !B64URL_RE.test(raw)) {
    v2Unprocessable(`${label} 必须为无填充 Base64URL`);
  }
  const pad = '='.repeat((4 - (raw.length % 4)) % 4);
  return Buffer.from(raw.replaceAll('-', '+').replaceAll('_', '/') + pad, 'base64');
}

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

export function validatePushTarget(input: PushSubscriptionInput) {
  const { platform = 'web_push', deviceToken } = input;
  if (platform === 'web_push') {
    if (deviceToken !== undefined) v2Unprocessable('Web Push 不接受设备令牌');
    const endpoint = validatePushEndpoint(input.endpoint);
    const keys = validatePushKeys(input.keys);
    return { platform, endpoint, deviceToken: null, ...keys } as const;
  }
  if ((platform !== 'fcm' && platform !== 'apns') || input.endpoint !== undefined || input.keys !== undefined ||
      typeof deviceToken !== 'string' ||
      !(platform === 'fcm' ? /^[A-Za-z0-9_:-]{1,4000}$/ : /^[a-fA-F0-9]{64}$/).test(deviceToken)) {
    v2Unprocessable('推送平台或设备令牌无效');
  }
  // Legacy web fields are NOT NULL. Use non-routable placeholders, never the device token.
  return { platform, endpoint: null, deviceToken: platform === 'apns' ? deviceToken.toLowerCase() : deviceToken,
    p256dh: '-', auth: '-' } as const;
}

export function publicPushTarget(platform: PushPlatform, endpoint: string) {
  if (platform !== 'web_push') return { platform, endpoint: '', endpointHash: null, hasDeviceToken: true };
  return {
    platform,
    endpoint: new URL(endpoint).origin,
    endpointHash: createHash('sha256').update(endpoint).digest('hex')
  };
}

export function normalizeUserAgent(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n]/g, ' ').trim().slice(0, 256);
}

function toPublicRecord(item: StoredPushSubscription): PushSubscriptionRecord {
  return {
    id: item.id,
    userId: item.userId,
    ...publicPushTarget(item.platform, item.endpoint),
    userAgent: item.userAgent,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  };
}

export function createPushSubscriptionStore() {
  const byId = new Map<string, StoredPushSubscription>();

  function list(userId: number): PushSubscriptionRecord[] {
    return Array.from(byId.values())
      .filter(row => row.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(toPublicRecord);
  }

  function upsert(userId: number, input: PushSubscriptionInput, now = new Date()): PushSubscriptionRecord {
    const target = validatePushTarget(input);
    const userAgent = target.platform === 'web_push' ? normalizeUserAgent(input.userAgent) : '';
    const stamp = now.toISOString();

    const existing = Array.from(byId.values()).find(row => target.deviceToken === null
      ? row.endpoint === target.endpoint : row.deviceToken === target.deviceToken);
    if (existing) {
      if (existing.userId !== userId || existing.platform !== target.platform) v2Unprocessable('请先解除原订阅，再重新登记');
      existing.p256dh = target.p256dh;
      existing.auth = target.auth;
      if (userAgent) existing.userAgent = userAgent;
      existing.updatedAt = stamp;
      return toPublicRecord(existing);
    }

    const userCount = Array.from(byId.values()).filter(row => row.userId === userId).length;
    if (userCount >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
      v2Unprocessable(`单个用户最多绑定 ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} 个 Push 订阅`);
    }

    const id = randomUUID().replaceAll('-', '');
    const created: StoredPushSubscription = {
      id,
      userId,
      ...target,
      endpoint: target.endpoint ?? 'native:' + id,
      userAgent,
      createdAt: stamp,
      updatedAt: stamp
    };
    byId.set(created.id, created);
    return toPublicRecord(created);
  }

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

export const defaultPushSubscriptionStore = createPushSubscriptionStore();
