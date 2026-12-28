import { b31Unprocessable as v2Unprocessable } from './errors';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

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

export function parseHhMmMinutes(raw: unknown): number {
  if (typeof raw !== 'string') v2Unprocessable('时间格式必须为 HH:MM');
  const match = HHMM_RE.exec(raw);
  if (!match) v2Unprocessable('时间格式必须为 00:00-23:59 的 HH:MM');
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isValidIanaTimeZone(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function isInQuietHours(
  instant: Date | string,
  prefs: Pick<NotificationPreferences, 'quietHoursEnabled' | 'quietStart' | 'quietEnd' | 'timezone'>
): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const date = typeof instant === 'string' ? new Date(instant) : instant;
  if (Number.isNaN(date.getTime())) v2Unprocessable('无效时间戳');
  if (!isValidIanaTimeZone(prefs.timezone)) v2Unprocessable('无效 IANA 时区');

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

export function createNotificationPreferencesStore() {
  const byUser = new Map<number, NotificationPreferences>();

  function get(userId: number): NotificationPreferences {
    const existing = byUser.get(userId);
    if (existing) return { ...existing };
    return defaultNotificationPreferences(userId, new Date(0));
  }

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

export const defaultNotificationPreferencesStore = createNotificationPreferencesStore();

const alertColumns = new Map<string, string>([
  ['mention', 'MENTIONS'],
  ['like', 'LIKES'],
  ['reply', 'REPLIES'],
  ['comment', 'REPLIES'],
  ['follow', 'FOLLOWS'],
  ['direct_message', 'DIRECT_MESSAGES'],
  ['group_invite', 'GROUP_EVENTS'],
  ['group_post', 'GROUP_EVENTS'],
  ['group_comment', 'GROUP_EVENTS'],
  ['retweet', 'PUSH_ENABLED']
]);

export function isCommunityAlert(type: string): boolean {
  return alertColumns.has(type);
}

// Applied after the legacy account/type gates, only to notification_created.
export function allowsCommunityAlert(
  type: string,
  row: Record<string, unknown>,
  instant = new Date()
): boolean {
  const column = alertColumns.get(type);
  if (!column) return true;
  if (Number(row.PUSH_ENABLED) !== 1 || Number(row[column]) !== 1) return false;
  if (row.QUIET_HOURS_ENABLED === 0 || row.QUIET_HOURS_ENABLED === '0') return true;
  if (Number(row.QUIET_HOURS_ENABLED) !== 1) return false;
  return !isInQuietHours(instant, {
    quietHoursEnabled: true,
    quietStart: String(row.QUIET_START),
    quietEnd: String(row.QUIET_END),
    timezone: String(row.TIMEZONE)
  });
}
