/**
 * 前端业务服务层统一聚合导出入口（Barrel File）。
 *
 * 职责与核心流程：
 * - 集中导出账号、认证、聊天、群组、内容审核、通知、帖子与用户八大核心领域的服务函数；
 * - 同步透传各领域 ViewModel 类型与 v2 API DTO 类型，方便页面组件与 Store 统一通过 `@/services` 引入。
 */
// 业务领域前端服务函数
export * from './account';
export * from './auth';
export * from './chat';
export * from './groups';
export * from './moderation';
export * from './notifications';
export * from './posts';
export * from './users';
// 配套 ViewModel 与 v2 接口契约类型
export * from '@/types/account';
export * from '@/types/auth';
export * from '@/types/moderation';
export * from '@/types/notifications';
export * from '@/types/posts';
export * from '@/types/users';
export * from '@/types/v2';
