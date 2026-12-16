// API v2 核心领域客户端聚合入口：统一重导出认证、聊天、群组、通知、帖子、用户接口及共享 V2 类型定义，
// 便于页面与组合式函数从单一路径按需引入。
export * from './auth';
export * from './chat';
export * from './groups';
export * from './notifications';
export * from './posts';
export * from './users';
export * from '@/types/v2';
