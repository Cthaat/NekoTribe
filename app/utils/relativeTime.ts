/**
 * 帖子与通知时间展示格式化工具。
 * 职责：提供面向时间线卡片的分段相对时间格式，以及面向悬浮提示/详情页的完整本地日期时间格式，
 * 支持中英文双语并针对无效时间字符串安全回退为原始输入。
 */
import { formatDistanceToNowStrict } from 'date-fns';
import { enUS, zhCN } from 'date-fns/locale';

/**
 * 将 ISO 时间字符串格式化为紧凑的相对时间文本（支持中/英文）。
 * 分段策略：<1 分钟显示“刚刚/now”；<24 小时显示精确分钟或小时；1~6 天显示“N天/Nd”；
 * 超过 7 天且同年显示月日；跨年显示完整年月日；无法解析为合法时间时原样返回 `iso`。
 */
export function formatRelativeTime(iso: string, locale: 'zh' | 'en' | string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const isZh = locale.toLowerCase().startsWith('zh');

  // 1 分钟以内（含轻微客户端时钟偏差导致的负差值）统一显示为“刚刚/now”
  if (diffMs < 60_000) {
    return isZh ? '刚刚' : 'now';
  }
  // 24 小时以内使用 date-fns 严格相对距离；中文环境下压缩数字与单位间空格（如“3小时”）
  if (diffMs < 24 * 60 * 60 * 1000) {
    return formatDistanceToNowStrict(date, {
      locale: isZh ? zhCN : enUS,
      addSuffix: false
    }).replace(/\s+/g, isZh ? '' : ' ');
  }
  // 1~6 天内展示紧凑天数，至少兜底为 1 天
  if (diffMs < 7 * 24 * 60 * 60 * 1000) {
    const days = Math.max(1, Math.floor(diffMs / (24 * 60 * 60 * 1000)));
    return isZh ? `${days}天` : `${days}d`;
  }
  // 超过一周按是否跨年决定是否省略年份
  if (date.getFullYear() === now.getFullYear()) {
    return isZh
      ? `${date.getMonth() + 1}月${date.getDate()}日`
      : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  return isZh
    ? `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
    : date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * 将 ISO 时间字符串格式化为包含年月日及 24/本地时分的完整时间戳，常用于 `title` 悬浮提示；
 * 非法时间字符串安全回退原值。
 */
export function formatFullTime(iso: string, locale: 'zh' | 'en' | string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const isZh = locale.toLowerCase().startsWith('zh');
  return date.toLocaleString(isZh ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}
