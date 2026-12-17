/**
 * 站内信 / 通知信箱视图模型类型定义：
 * 由邮件中心列表与详情面板共享，统一描述通知主体、结构化详情键值项及关联内容预览卡片。
 */

/** 信件详情区的单条元数据键值对（如触发者、时间、群组等）。 */
export interface MailDetailItem {
  label: string;
  value: string;
}

/** 站内信附带的关联资源摘要卡片（如原帖、评论或群组链接预览）。 */
export interface MailPreview {
  title: string;
  text: string;
  to: string | null;
}

/** 渲染单封站内信/系统通知所需的完整规范化条目。 */
export interface MailItem {
  id: string;
  avatar: string;
  name: string;
  email: string;
  subject: string;
  text: string;
  date: string;
  read: boolean;
  labels: string[];
  type: string;
  typeLabel: string;
  priority: string;
  priorityLabel: string;
  href: string | null;
  actorHref: string | null;
  primaryActionLabel: string;
  details: MailDetailItem[];
  primaryPreview: MailPreview | null;
  secondaryPreview: MailPreview | null;
  // 可选：安全审计/登录提醒类通知携带的原始 User-Agent 字符串
  rawUserAgent?: string | null;
  // 可选：触发该通知的用户 ID，供头像跳转或快捷交互使用
  actorId?: number | null;
}
