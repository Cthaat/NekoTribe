/**
 * B3.1 用户通知偏好配置与免打扰时段（Quiet Hours）判定服务：
 * 校验 `HH:MM` 时间点与 IANA 时区，支持按用户时区准确判定日内与跨午夜免打扰窗口，
 * 并提供按用户隔离的局部补丁更新内存存储。
 */
import { b31Unprocessable as v2Unprocessable } from './errors';

/** 24 小时制 `HH:MM` 严格校验正则（00:00 至 23:59）。 */
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 单个用户的完整通知渠道开关与免打扰时间窗配置。 */
export interface NotificationPreferences {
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

/** 允许通过 `patch` 局部修改的布尔开关字段白名单。 */
const BOOL_KEYS = [
  'mentions',
  'replies',
  'likes',
  'follows',
  'directMessages',
  'groupEvents',
  'pushEnabled',
  'quietHoursEnabled'
] as const;

/** 将 `HH:MM` 字符串解析为距离当天 00:00 的分钟数（0~1439），格式非法时抛 422。 */
export function parseHhMmMinutes(raw: unknown): number {
  if (typeof raw !== 'string') v2Unprocessable('时间格式必须为 HH:MM');
  const match = HHMM_RE.exec(raw);
  if (!match) v2Unprocessable('时间格式必须为 00:00-23:59 的 HH:MM');
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 利用运行时 `Intl.DateTimeFormat` 校验字符串是否为合法且受支持的 IANA 时区名。 */
export function isValidIanaTimeZone(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw }).format(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断指定绝对时刻 `instant` 在用户时区下是否处于免打扰窗口内。
 * 窗口区间规则：起止相等视为全天免打扰；`start < end` 为同日 `[start, end)`；`start > end` 为跨午夜 `[start, 24:00) ∪ [00:00, end)`。
 */
export function isInQuietHours(
  instant: Date | string,
  prefs: Pick<NotificationPreferences, 'quietHoursEnabled' | 'quietStart' | 'quietEnd' | 'timezone'>
): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const date = typeof instant === 'string' ? new Date(instant) : instant;
  if (Number.isNaN(date.getTime())) v2Unprocessable('无效时间戳');
  if (!isValidIanaTimeZone(prefs.timezone)) v2Unprocessable('无效 IANA 时区');

  // 使用 h23（00~23）周期格式化，避免部分 locale 把午夜表示为 24:xx 造成边界误判。
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: prefs.timezone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(date);
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  const nowMinutes = hour * 60 + minute;

  const start = parseHhMmMinutes(prefs.quietStart);
  const end = parseHhMmMinutes(prefs.quietEnd);
  if (start === end) return true;
  if (start < end) return nowMinutes >= start && nowMinutes < end;
  return nowMinutes >= start || nowMinutes < end;
}

/** 构造新用户默认通知偏好（全渠道开启，免打扰默认关闭、区间 22:00-07:00 UTC）。 */
export function defaultNotificationPreferences(userId: number, now = new Date()): NotificationPreferences {
  return {
    userId,
    mentions: true,
    replies: true,
    likes: true,
    follows: true,
    directMessages: true,
    groupEvents: true,
    pushEnabled: true,
    quietHoursEnabled: false,
    quietStart: '22:00',
    quietEnd: '07:00',
    timezone: 'UTC',
    updatedAt: now.toISOString()
  };
}

/** 创建按 `userId` 隔离的通知偏好内存存储，对外读写均返回防御性浅拷贝。 */
export function createNotificationPreferencesStore() {
  const byUser = new Map<number, NotificationPreferences>();

  /** 读取用户当前通知偏好；尚未保存过配置时返回 epoch 0 时间戳的默认值。 */
  function get(userId: number): NotificationPreferences {
    const existing = byUser.get(userId);
    if (existing) return { ...existing };
    return defaultNotificationPreferences(userId, new Date(0));
  }

  /**
   * 局部更新用户通知偏好：先在副本上完整校验所有传入布尔键、免打扰时间与时区，
   * 全部通过后再原子写回存储，避免部分字段合法导致脏写。
   */
  function patch(
    userId: number,
    input: Record<string, unknown>,
    now = new Date()
  ): NotificationPreferences {
    const current = byUser.get(userId) ?? defaultNotificationPreferences(userId, now);
    const next: NotificationPreferences = { ...current };

    for (const key of BOOL_KEYS) {
      if (key in input) {
        if (typeof input[key] !== 'boolean') {
          v2Unprocessable(`${key} 必须为布尔值`);
        }
        next[key] = input[key] as boolean;
      }
    }
    if ('quietStart' in input) {
      parseHhMmMinutes(input.quietStart);
      next.quietStart = input.quietStart as string;
    }
    if ('quietEnd' in input) {
      parseHhMmMinutes(input.quietEnd);
      next.quietEnd = input.quietEnd as string;
    }
    if ('timezone' in input) {
      if (!isValidIanaTimeZone(input.timezone)) {
        v2Unprocessable('timezone 必须为合法 IANA 时区标识');
      }
      next.timezone = input.timezone;
    }
    next.updatedAt = now.toISOString();
    byUser.set(userId, next);
    return { ...next };
  }

  return { get, patch };
}

/** 默认进程级单例通知偏好存储，供 B3.1 偏好接口共用。 */
export const defaultNotificationPreferencesStore = createNotificationPreferencesStore();
