/**
 * B31 客户端核心协议工具模块。
 * 职责：集中维护 Web Push 订阅、通知偏好与免打扰时段、串推（Thread）、用户列表及数据导出功能的
 * 配额常量、数据结构、请求前置校验、响应信封运行时解析与错误归一化分类。
 * 关键不变量：所有校验与解析均在失败时抛出固定错误码，保证前端提交前与服务端契约一致并拦截不安全端点。
 */

// B31 功能配额与字段长度上限常量，需与后端校验规则保持一致
export const B31_MAX_PUSH_SUBSCRIPTIONS = 10;
export const B31_MAX_PUSH_ENDPOINT_BYTES = 2048;
export const B31_MAX_THREAD_POSTS = 25;
export const B31_MAX_POST_CONTENT_CHARS = 2000;
export const B31_MAX_LISTS_PER_USER = 20;
export const B31_MAX_LIST_MEMBERS = 200;
export const B31_MAX_LIST_NAME_CHARS = 64;
export const B31_MAX_LIST_DESC_CHARS = 256;

// 允许的数据导出归档格式及其联合类型
export const B31_EXPORT_FORMATS = ['json', 'markdown', 'zip'] as const;
export type B31ExportFormat = (typeof B31_EXPORT_FORMATS)[number];

// 数据导出异步任务生命周期状态枚举
export const B31_EXPORT_STATUSES = [
  'pending',
  'running',
  'ready',
  'expired'
] as const;
export type B31ExportStatus = (typeof B31_EXPORT_STATUSES)[number];

// 串推/帖子可见范围枚举
export const B31_POST_VISIBILITIES = [
  'public',
  'followers',
  'private'
] as const;
export type B31PostVisibility = (typeof B31_POST_VISIBILITIES)[number];

// 用户自定义列表可见范围枚举
export const B31_LIST_VISIBILITIES = ['public', 'private'] as const;
export type B31ListVisibility = (typeof B31_LIST_VISIBILITIES)[number];

/** 单条 Web Push 订阅记录的接口契约。 */
export interface B31PushSubscriptionRecord {
  id: string;
  userId: number;
  endpoint: string;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

/** 用户全量通知偏好及免打扰时段配置。 */
export interface B31NotificationPreferences {
  userId: number;
  mentions: boolean;
  replies: boolean;
  likes: boolean;
  follows: boolean;
  directMessages: boolean;
  groupEvents: boolean;
  pushEnabled: boolean;
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  timezone: string;
  updatedAt: string;
}

/** 通知偏好局部更新负载（剔除服务端只读字段 userId 与 updatedAt）。 */
export type B31NotificationPreferencesPatch = Partial<
  Omit<B31NotificationPreferences, 'userId' | 'updatedAt'>
>;

/** 串推中的单条帖子记录。 */
export interface B31ThreadPostRecord {
  id: number;
  authorId: number;
  threadId: number;
  threadPosition: number;
  content: string;
  visibility: B31PostVisibility;
  deleted?: boolean;
  createdAt: string;
}

/** 串推创建或查询返回的聚合结果。 */
export interface B31PostThreadResult {
  threadId: number;
  posts: B31ThreadPostRecord[];
}

/** 用户自定义关注列表记录。 */
export interface B31UserListRecord {
  id: number;
  ownerId: number;
  name: string;
  description: string;
  visibility: B31ListVisibility;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

/** 账号数据导出任务记录；产物未生成或已过期时 artifactBytes 为 null。 */
export interface B31ExportJobRecord {
  id: string;
  userId: number;
  format: B31ExportFormat;
  status: B31ExportStatus;
  createdAt: string;
  expiresAt: string;
  artifactBytes: number | null;
}

/** 归一化后的前端错误语义分类，供 UI 层统一映射提示文案与恢复动作。 */
export type B31ErrorKind =
  | 'unavailable'
  | 'conflict'
  | 'expired'
  | 'validation'
  | 'unauthorized'
  | 'error';

// 复用单个 UTF-8 编码器实例，避免频繁校验字节长度时重复分配
const utf8Encoder = new TextEncoder();
// 禁止作为 Web Push 端点的本地/内网/暗网保留域名后缀，降低 SSRF 风险
const BLOCKED_PUSH_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'home.arpa',
  'onion'
] as const;
// 无填充 Base64URL 字符集校验正则
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
// 标准 RFC DNS 标签校验正则（1-63 位字母数字与中间连字符）
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// 24 小时制 HH:MM 时间格式正则
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * 判断公开运行时配置是否显式启用了 B31 客户端功能开关。
 * 采用严格布尔判断，避免字符串或真值配置误开启实验性能力。
 */
export function isB31ClientEnabled(
  publicConfig?: Record<string, unknown> | null
): boolean {
  return publicConfig?.b31ClientEnabled === true;
}

/** 计算字符串的 UTF-8 编码字节长度，用于对齐后端按字节计数的配额限制。 */
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

/**
 * 检查主机名是否为 IP 字面量、保留内网后缀或非法 FQDN。
 * 返回 true 表示不安全或不合法，应拒绝作为 Web Push 订阅端点。
 */
function isIpLikeOrInvalidFqdn(host: string): boolean {
  // 拒绝空主机、IPv6 方括号及含冒号端口/地址形式
  if (!host || host.includes('[') || host.includes(']') || host.includes(':')) {
    return true;
  }
  // 规范化为小写并去除 FQDN 末尾可选的根点
  const clean = host.replace(/\.$/, '').toLowerCase();
  // 域名总长不得超过 253 且必须包含多级标签（排除单标签内网主机名）
  if (!clean || clean.length > 253 || !clean.includes('.')) {
    return true;
  }
  // 命中保留内网或暗网后缀时直接拦截
  if (
    BLOCKED_PUSH_SUFFIXES.some(
      suffix => clean === suffix || clean.endsWith(`.${suffix}`)
    )
  ) {
    return true;
  }
  const labels = clean.split('.');
  if (!labels.every(label => DNS_LABEL_RE.test(label))) {
    return true;
  }
  // 拦截十进制/十六进制/八进制变形 IPv4，以及纯数字顶级域（RFC 规定 TLD 不可为纯数字）
  if (
    labels.every(label => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(label)) ||
    /^\d+$/.test(labels[labels.length - 1] ?? '')
  ) {
    return true;
  }
  return false;
}

/**
 * 校验并规范化 Web Push 订阅端点 URL。
 * 约束：必须为 HTTPS（无端口或 443）、不含凭据与控制字符、主机为合法公网 FQDN 且不超字节上限；
 * 返回清空 hash 后的规范化 URL，不满足时统一抛出 `B31_INVALID_PUSH_ENDPOINT`。
 */
export function validateB31PushEndpoint(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    !raw ||
    utf8ByteLength(raw) > B31_MAX_PUSH_ENDPOINT_BYTES
  ) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  // 拒绝控制字符、空格与反斜杠，避免不同 URL 解析器对畸形输入产生歧义
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/u.test(raw)) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  // 提前检查原始 authority 段，拦下嵌入 userinfo(@)、百分号编码或悬空冒号等绕过写法
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (!authority || /[@%]/.test(authority) || authority.endsWith(':')) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  // 仅允许默认 HTTPS 端口，禁止指向非标准端口服务
  if (parsed.port && parsed.port !== '443') {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIpLikeOrInvalidFqdn(host)) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  // 清除无意义的片段标识符，返回标准序列化地址
  parsed.hash = '';
  return parsed.href;
}

/**
 * 将无填充 Base64URL 字符串解码为字节数组。
 * 用于校验 Web Push 密钥的实际字节长度与前缀，格式或解码失败时抛出指定错误码。
 */
function decodeBase64UrlBytes(raw: unknown, code: string): Uint8Array {
  if (typeof raw !== 'string' || !B64URL_RE.test(raw)) {
    throw new Error(code);
  }
  // 补齐标准 Base64 所需的 '=' 填充并替换 URL 安全字符
  const pad = '='.repeat((4 - (raw.length % 4)) % 4);
  const b64 = raw.replaceAll('-', '+').replaceAll('_', '/') + pad;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    throw new Error(code);
  }
}

/**
 * 校验 Web Push 订阅加密密钥对（`p256dh` 与 `auth`）。
 * 约束：`p256dh` 须为 87 位 Base64URL，解码后为 65 字节未压缩 P-256 公钥（首字节 0x04）；
 * `auth` 须为 22 位 Base64URL，解码后为 16 字节鉴权密钥。
 */
export function validateB31PushKeys(raw: unknown): {
  p256dh: string;
  auth: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('B31_INVALID_PUSH_KEYS');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.p256dh !== 'string' || obj.p256dh.length !== 87) {
    throw new Error('B31_INVALID_PUSH_P256DH');
  }
  const p256dhBytes = decodeBase64UrlBytes(
    obj.p256dh,
    'B31_INVALID_PUSH_P256DH'
  );
  // 0x04 表示 SEC1 未压缩椭圆曲线点格式（1 字节前缀 + 32 字节 X + 32 字节 Y）
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    throw new Error('B31_INVALID_PUSH_P256DH');
  }
  if (typeof obj.auth !== 'string' || obj.auth.length !== 22) {
    throw new Error('B31_INVALID_PUSH_AUTH');
  }
  const authBytes = decodeBase64UrlBytes(obj.auth, 'B31_INVALID_PUSH_AUTH');
  if (authBytes.length !== 16) {
    throw new Error('B31_INVALID_PUSH_AUTH');
  }
  return { p256dh: obj.p256dh, auth: obj.auth };
}

/** 将 `HH:MM` 格式时间解析为自 00:00 起的分钟总数，非法格式抛出 `B31_INVALID_TIME`。 */
export function parseB31HhMmMinutes(raw: unknown): number {
  if (typeof raw !== 'string') throw new Error('B31_INVALID_TIME');
  const match = HHMM_RE.exec(raw);
  if (!match) throw new Error('B31_INVALID_TIME');
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 校验字符串是否为当前 JS 运行时可识别的 IANA 时区标识（长度不超过 64）。 */
export function isValidB31IanaTimeZone(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw }).format(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断指定时间点在用户的 IANA 时区下是否处于免打扰时段内（左闭右开 `[start, end)`）。
 * 支持起止时间相同（视为全天静默）以及跨午夜区间（`start > end`）。
 */
export function isInB31QuietHours(
  instant: Date | string,
  prefs: Pick<
    B31NotificationPreferences,
    'quietHoursEnabled' | 'quietStart' | 'quietEnd' | 'timezone'
  >
): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const date = typeof instant === 'string' ? new Date(instant) : instant;
  if (Number.isNaN(date.getTime())) throw new Error('B31_INVALID_TIMESTAMP');
  if (!isValidB31IanaTimeZone(prefs.timezone)) {
    throw new Error('B31_INVALID_TIMEZONE');
  }
  // 使用 h23 小时制提取目标时区下的本地时分，避免 24:00 边界或 12 小时制歧义
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: prefs.timezone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(date);
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  const nowMinutes = hour * 60 + minute;

  const start = parseB31HhMmMinutes(prefs.quietStart);
  const end = parseB31HhMmMinutes(prefs.quietEnd);
  // 起止一致代表全天候静默；start < end 为当日连续区间；否则为跨午夜两段并集
  if (start === end) return true;
  if (start < end) return nowMinutes >= start && nowMinutes < end;
  return nowMinutes >= start || nowMinutes < end;
}

// 允许局部更新及信封校验的布尔型通知开关字段白名单
const PREF_BOOL_KEYS = [
  'mentions',
  'replies',
  'likes',
  'follows',
  'directMessages',
  'groupEvents',
  'pushEnabled',
  'quietHoursEnabled'
] as const;

/**
 * 按白名单校验通知偏好局部更新负载，并仅拷贝显式提供的合法字段，
 * 防止未知键或类型错误污染服务端偏好配置。
 */
export function validateB31NotificationPreferencesPatch(
  patch: B31NotificationPreferencesPatch
): B31NotificationPreferencesPatch {
  const out: B31NotificationPreferencesPatch = {};
  for (const key of PREF_BOOL_KEYS) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') {
        throw new Error('B31_INVALID_PREFERENCE');
      }
      out[key] = patch[key];
    }
  }
  if (patch.quietStart !== undefined) {
    parseB31HhMmMinutes(patch.quietStart);
    out.quietStart = patch.quietStart;
  }
  if (patch.quietEnd !== undefined) {
    parseB31HhMmMinutes(patch.quietEnd);
    out.quietEnd = patch.quietEnd;
  }
  if (patch.timezone !== undefined) {
    if (!isValidB31IanaTimeZone(patch.timezone)) {
      throw new Error('B31_INVALID_TIMEZONE');
    }
    out.timezone = patch.timezone;
  }
  return out;
}

/**
 * 校验并标准化创建串推（Thread）的请求负载。
 * 约束：条数在 1..B31_MAX_THREAD_POSTS 之间，每条去空白后非空且 Unicode 码点数不超上限；
 * 提交内容保留原始排版（不裁剪首尾空白），可见性缺省为 `public`。
 */
export function validateB31CreatePostThread(payload: {
  items: string[];
  visibility?: B31PostVisibility;
}): { items: Array<{ content: string }>; visibility: B31PostVisibility } {
  if (
    !Array.isArray(payload.items) ||
    payload.items.length < 1 ||
    payload.items.length > B31_MAX_THREAD_POSTS
  ) {
    throw new Error('B31_INVALID_THREAD_ITEMS');
  }
  const vis: B31PostVisibility = payload.visibility ?? 'public';
  if (!B31_POST_VISIBILITIES.includes(vis)) {
    throw new Error('B31_INVALID_POST_VISIBILITY');
  }
  const normalized = payload.items.map(raw => {
    if (typeof raw !== 'string') throw new Error('B31_INVALID_THREAD_ITEMS');
    const trimmed = raw.trim();
    // 使用 Array.from 按 Unicode 码点计数，正确处理 emoji 等代理对字符
    if (!trimmed || Array.from(raw).length > B31_MAX_POST_CONTENT_CHARS) {
      throw new Error('B31_INVALID_THREAD_ITEMS');
    }
    return { content: raw };
  });
  return { items: normalized, visibility: vis };
}

/**
 * 校验并标准化新建用户列表的请求负载。
 * 名称必填且去首尾空白，描述可选，可见性默认设为 `private`。
 */
export function validateB31CreateList(payload: {
  name: string;
  description?: string;
  visibility?: B31ListVisibility;
}): { name: string; description: string; visibility: B31ListVisibility } {
  if (typeof payload.name !== 'string') throw new Error('B31_INVALID_LIST_NAME');
  const name = payload.name.trim();
  if (!name || Array.from(name).length > B31_MAX_LIST_NAME_CHARS) {
    throw new Error('B31_INVALID_LIST_NAME');
  }
  const descRaw = payload.description ?? '';
  if (typeof descRaw !== 'string') throw new Error('B31_INVALID_LIST_DESC');
  const description = descRaw.trim();
  if (Array.from(description).length > B31_MAX_LIST_DESC_CHARS) {
    throw new Error('B31_INVALID_LIST_DESC');
  }
  const visibility: B31ListVisibility = payload.visibility ?? 'private';
  if (!B31_LIST_VISIBILITIES.includes(visibility)) {
    throw new Error('B31_INVALID_LIST_VISIBILITY');
  }
  return { name, description, visibility };
}

/**
 * 校验用户列表局部更新负载，仅对传入字段执行非空、码点长度与枚举检查并输出精简补丁。
 */
export function validateB31PatchList(payload: {
  name?: string;
  description?: string;
  visibility?: B31ListVisibility;
}): { name?: string; description?: string; visibility?: B31ListVisibility } {
  const out: {
    name?: string;
    description?: string;
    visibility?: B31ListVisibility;
  } = {};
  if (payload.name !== undefined) {
    if (typeof payload.name !== 'string') throw new Error('B31_INVALID_LIST_NAME');
    const name = payload.name.trim();
    if (!name || Array.from(name).length > B31_MAX_LIST_NAME_CHARS) {
      throw new Error('B31_INVALID_LIST_NAME');
    }
    out.name = name;
  }
  if (payload.description !== undefined) {
    if (typeof payload.description !== 'string') {
      throw new Error('B31_INVALID_LIST_DESC');
    }
    const description = payload.description.trim();
    if (Array.from(description).length > B31_MAX_LIST_DESC_CHARS) {
      throw new Error('B31_INVALID_LIST_DESC');
    }
    out.description = description;
  }
  if (payload.visibility !== undefined) {
    if (!B31_LIST_VISIBILITIES.includes(payload.visibility)) {
      throw new Error('B31_INVALID_LIST_VISIBILITY');
    }
    out.visibility = payload.visibility;
  }
  return out;
}

/** 校验创建数据导出任务的格式参数是否属于白名单枚举。 */
export function validateB31CreateExport(format: unknown): {
  format: B31ExportFormat;
} {
  if (
    typeof format !== 'string' ||
    !B31_EXPORT_FORMATS.includes(format as B31ExportFormat)
  ) {
    throw new Error('B31_INVALID_EXPORT_FORMAT');
  }
  return { format: format as B31ExportFormat };
}

/** 运行时断言响应值为非数组对象，作为各类 API 信封解包的基础守卫。 */
function asObj(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('B31_INVALID_ENVELOPE');
  }
  return raw as Record<string, unknown>;
}

/** 校验单条 Web Push 订阅记录的必填字段类型。 */
function parsePushSubscription(raw: unknown): B31PushSubscriptionRecord {
  const obj = asObj(raw);
  if (
    typeof obj.id !== 'string' ||
    typeof obj.userId !== 'number' ||
    typeof obj.endpoint !== 'string' ||
    typeof obj.userAgent !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.updatedAt !== 'string'
  ) {
    throw new Error('B31_INVALID_PUSH_RECORD');
  }
  return obj as unknown as B31PushSubscriptionRecord;
}

/** 解析并校验 Web Push 订阅列表响应信封（`{ data: [...] }`）。 */
export function parseB31PushSubscriptionsEnvelope(
  envelope: unknown
): B31PushSubscriptionRecord[] {
  const env = asObj(envelope);
  if (!Array.isArray(env.data)) throw new Error('B31_INVALID_ENVELOPE');
  return env.data.map(parsePushSubscription);
}

/** 解析并校验单条 Web Push 订阅响应信封（`{ data: {...} }`）。 */
export function parseB31PushSubscriptionEnvelope(
  envelope: unknown
): B31PushSubscriptionRecord {
  return parsePushSubscription(asObj(envelope).data);
}

/** 解析并校验用户通知偏好响应信封，确保所有布尔开关与时段字段均符合契约。 */
export function parseB31NotificationPreferencesEnvelope(
  envelope: unknown
): B31NotificationPreferences {
  const data = asObj(asObj(envelope).data);
  if (
    typeof data.userId !== 'number' ||
    typeof data.quietStart !== 'string' ||
    typeof data.quietEnd !== 'string' ||
    typeof data.timezone !== 'string'
  ) {
    throw new Error('B31_INVALID_ENVELOPE');
  }
  for (const key of PREF_BOOL_KEYS) {
    if (typeof data[key] !== 'boolean') {
      throw new Error('B31_INVALID_ENVELOPE');
    }
  }
  return data as unknown as B31NotificationPreferences;
}

/** 校验串推或列表时间线中的单条帖子记录字段与可见性枚举。 */
function parseThreadPost(raw: unknown): B31ThreadPostRecord {
  const obj = asObj(raw);
  if (
    typeof obj.id !== 'number' ||
    typeof obj.authorId !== 'number' ||
    typeof obj.threadId !== 'number' ||
    typeof obj.threadPosition !== 'number' ||
    typeof obj.content !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    !B31_POST_VISIBILITIES.includes(obj.visibility as B31PostVisibility)
  ) {
    throw new Error('B31_INVALID_THREAD_POST');
  }
  return obj as unknown as B31ThreadPostRecord;
}

/** 解析并校验整串帖子（Thread）响应信封。 */
export function parseB31PostThreadEnvelope(
  envelope: unknown
): B31PostThreadResult {
  const data = asObj(asObj(envelope).data);
  if (typeof data.threadId !== 'number' || !Array.isArray(data.posts)) {
    throw new Error('B31_INVALID_ENVELOPE');
  }
  return {
    threadId: data.threadId,
    posts: data.posts.map(parseThreadPost)
  };
}

/** 校验单条用户列表记录字段与可见性枚举。 */
function parseUserList(raw: unknown): B31UserListRecord {
  const obj = asObj(raw);
  if (
    typeof obj.id !== 'number' ||
    typeof obj.ownerId !== 'number' ||
    typeof obj.name !== 'string' ||
    typeof obj.description !== 'string' ||
    typeof obj.memberCount !== 'number' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.updatedAt !== 'string' ||
    !B31_LIST_VISIBILITIES.includes(obj.visibility as B31ListVisibility)
  ) {
    throw new Error('B31_INVALID_USER_LIST');
  }
  return obj as unknown as B31UserListRecord;
}

/** 解析并校验用户列表集合响应信封。 */
export function parseB31UserListsEnvelope(
  envelope: unknown
): B31UserListRecord[] {
  const env = asObj(envelope);
  if (!Array.isArray(env.data)) throw new Error('B31_INVALID_ENVELOPE');
  return env.data.map(parseUserList);
}

/** 解析并校验单个用户列表响应信封。 */
export function parseB31UserListEnvelope(
  envelope: unknown
): B31UserListRecord {
  return parseUserList(asObj(envelope).data);
}

/** 解析并校验用户列表时间线帖子数组响应信封。 */
export function parseB31ListTimelineEnvelope(
  envelope: unknown
): B31ThreadPostRecord[] {
  const env = asObj(envelope);
  if (!Array.isArray(env.data)) throw new Error('B31_INVALID_ENVELOPE');
  return env.data.map(parseThreadPost);
}

/** 解析并校验数据导出任务状态响应信封（`artifactBytes` 允许为 `null` 或数字）。 */
export function parseB31ExportJobEnvelope(
  envelope: unknown
): B31ExportJobRecord {
  const obj = asObj(asObj(envelope).data);
  if (
    typeof obj.id !== 'string' ||
    typeof obj.userId !== 'number' ||
    !B31_EXPORT_FORMATS.includes(obj.format as B31ExportFormat) ||
    !B31_EXPORT_STATUSES.includes(obj.status as B31ExportStatus) ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.expiresAt !== 'string' ||
    (obj.artifactBytes !== null && typeof obj.artifactBytes !== 'number')
  ) {
    throw new Error('B31_INVALID_EXPORT_JOB');
  }
  return obj as unknown as B31ExportJobRecord;
}

/**
 * 将底层 HTTP 客户端异常或业务错误响应归一化为 `B31ErrorKind`。
 * 兼容 Nuxt `$fetch`/ofetch 与 Axios 多种错误结构，优先提取标准状态码及约定五位业务码。
 */
export function classifyB31Error(error: unknown): B31ErrorKind {
  if (!error || typeof error !== 'object') return 'error';
  const err = error as {
    statusCode?: number;
    status?: number;
    code?: number;
    data?: { code?: number; status?: number };
    response?: { status?: number };
  };
  // 依次从常见请求库错误字段中提取 HTTP 状态码与业务码
  const httpStatus =
    err.statusCode ?? err.status ?? err.data?.status ?? err.response?.status;
  const bizCode = err.data?.code ?? err.code;
  // 按认证失效 -> 资源冲突 -> 资源过期 -> 参数校验 -> 不可用/未启用 的语义优先级分类
  if (httpStatus === 401 || bizCode === 40101) return 'unauthorized';
  if (httpStatus === 409 || bizCode === 40901) return 'conflict';
  if (httpStatus === 410 || bizCode === 41001) return 'expired';
  if (
    httpStatus === 422 ||
    httpStatus === 400 ||
    bizCode === 42201 ||
    bizCode === 40001
  ) {
    return 'validation';
  }
  if (
    httpStatus === 404 ||
    httpStatus === 503 ||
    bizCode === 40401 ||
    bizCode === 50301
  ) {
    return 'unavailable';
  }
  return 'error';
}
