/**
 * 用户偏好与登录态 Pinia Store（`stores/user.ts`）的核心类型声明文件。
 *
 * 职责与核心流程：
 * - 定义持久化在 `user-preferences-and-auth` Cookie 中的 `UserPreference` 完整结构及外观/隐私枚举类型；
 * - 供 `usePreferenceStore`、`plugins/ui-preferences.client.ts` 与各类设置页面共享强类型契约。
 */
import type {
  AuthSessionVM,
  CurrentUserVM
} from '@/services';

// 用户偏好设置类型定义（TypeScript）

/** 外观主题模式枚举：暗色、亮色或跟随操作系统偏好。 */
export type ThemeMode = 'dark' | 'light' | 'system';
/** 液态玻璃视觉强度：标准玻璃质感或减弱半透明效果。 */
export type GlassIntensity = 'standard' | 'subtle';
/** 全局字号档位（保留 `string` 兼容历史持久化值）。 */
export type FontSize =
  | 'normal'
  | 'large'
  | 'small'
  | string;
/** 应用界面语言码（主支持 `zh`/`en`，保留 `string` 供初始化规范化迁移）。 */
export type LanguageCode = 'zh' | 'en' | string;
/** 个人主页资料可见性策略。 */
export type ProfileVisibility =
  | 'public'
  | 'followers'
  | 'private';
/** 默认首页落地 Tab 标识。 */
export type HomeTab =
  | 'timeline'
  | 'trending'
  | 'notifications'
  | string;

/** 持久化于客户端/SSR 共享 Cookie 的用户偏好与当前认证会话快照模型。 */
export interface UserPreference {
  // 1. 主题相关
  theme_mode: ThemeMode; // 主题模式
  glass_intensity?: GlassIntensity; // 液态玻璃质感强度
  font_size: FontSize; // 字体大小
  language: LanguageCode; // 界面语言

  // 2. 隐私和安全
  show_online_status: boolean; // 是否显示在线状态
  allow_dm_from_strangers: boolean; // 允许陌生人私信
  profile_visibility: ProfileVisibility; // 个人资料可见范围

  // 3. 通知设置
  push_notification_enabled: boolean; // 推送通知开关
  email_notification_enabled: boolean; // 邮件通知开关
  notify_like: boolean; // 点赞通知
  notify_comment: boolean; // 评论通知
  notify_follow: boolean; // 关注通知
  notify_mention: boolean; // 提及通知

  // 4. 功能开关
  auto_play_video: boolean; // 自动播放视频
  show_sensitive_content: boolean; // 展示敏感内容
  compact_mode: boolean; // 紧凑视图模式

  // 5. 个性化体验
  default_home_tab: HomeTab; // 默认首页Tab
  custom_background?: string; // 自定义背景图/色（可选）
  badge_display: boolean; // 是否显示身份徽章

  // 6. 其他可扩展变量
  lastSeenTweetId?: number; // 上次访问首页时看到的推文ID（可选）
  lastSeenNotificationId?: number; // 上次查看通知的ID（可选）
  mute_keywords?: string[]; // 屏蔽关键词列表（可选）
  blocked_users?: number[]; // 屏蔽用户ID列表（可选）

  // 7. 用户登录相关
  user: CurrentUserVM; // 当前用户
  authSession: AuthSessionVM | null; // 当前会话信息

  // 更新时间戳等辅助字段
  updatedAt?: string; // ISO 时间字符串（可选）
}

