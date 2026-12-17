/**
 * 浏览器桌面通知（Web Notification）管理与派发工具。
 * 职责：检测安全上下文下的通知支持度、按用户 ID 隔离持久化设备级开关，
 * 并在综合账号偏好、浏览器授权状态与页面后台可见性后安全弹出桌面通知。
 */
import type { UserPreference } from '@/stores/type';

/** 桌面通知过滤所依赖的账号级通知开关子集。 */
type NotificationPreferences = Pick<UserPreference,
  'push_notification_enabled' | 'notify_like' | 'notify_comment' | 'notify_follow' | 'notify_mention'>;

/** 构造按正安全整数用户 ID 隔离的 localStorage 键名，避免同设备多账号互相串用开关。 */
function devicePreferenceKey(userId: number): string | null {
  return Number.isSafeInteger(userId) && userId > 0 ? `nekotribe:desktop-notifications:${userId}` : null;
}

/** 检测当前浏览器环境是否处于安全上下文且具备标准 Notification 构造器。 */
export function desktopNotificationsSupported(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && typeof window.Notification === 'function';
}

/** 读取指定用户在当前设备是否已开启桌面通知；隐私模式或存储受限时安全降级为 false。 */
export function desktopNotificationsEnabled(userId: number): boolean {
  const key = devicePreferenceKey(userId);
  if (!key) return false;
  try { return window.localStorage.getItem(key) === 'enabled'; } catch { return false; }
}

/** 写入或清除当前设备针对指定用户的桌面通知开关，返回本地持久化是否成功。 */
export function setDesktopNotificationsEnabled(userId: number, enabled: boolean): boolean {
  const key = devicePreferenceKey(userId);
  if (!key) return false;
  try {
    if (enabled) window.localStorage.setItem(key, 'enabled');
    else window.localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

/**
 * 依据账号通知偏好判断某类事件是否允许弹出桌面通知。
 * 必须先开启总开关 `push_notification_enabled`；各类评论事件统一受 `notify_comment` 控制，
 * 未显式归类的通知类型默认放行。
 */
function permitsNotification(type: string, settings: NotificationPreferences): boolean {
  if (!settings.push_notification_enabled) return false;
  switch (type) {
    case 'like': return settings.notify_like;
    case 'comment':
    case 'comment_created':
    case 'comment_reply':
    case 'group_comment': return settings.notify_comment;
    case 'follow': return settings.notify_follow;
    case 'mention': return settings.notify_mention;
    default: return true;
  }
}

/**
 * 在满足全部门禁条件时创建并展示浏览器桌面通知。
 * 前置条件：账号偏好允许、浏览器支持且已授权、当前标签页处于后台隐藏、当前设备开关开启。
 * 使用按用户聚合的 `tag` 合并连续提醒，点击通知后自动关闭并触发 `activate` 聚焦/导航回调。
 */
export function showDesktopNotification({ userId, type, settings, title, body, activate }: {
  userId: number;
  type: string;
  settings: NotificationPreferences;
  title: string;
  body: string;
  activate: () => void;
}): Notification | null {
  // 任一门禁不满足（含页面正处于前台可见）时静默跳过，避免打扰当前浏览
  if (!permitsNotification(type, settings) || !desktopNotificationsSupported() ||
      window.Notification.permission !== 'granted' || document.visibilityState !== 'hidden' ||
      !desktopNotificationsEnabled(userId)) return null;

  try {
    const notification = new window.Notification(title, { body, tag: `nekotribe-inbox-${userId}` });
    notification.onclick = () => { notification.close(); activate(); };
    return notification;
  } catch { return null; }
}
