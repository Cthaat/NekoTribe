// POST /api/v2/users/me/ai-provider/test 路由入口：在线探活验证当前用户提供或已保存的个人 AI 提供方配置连通性。
// 使用 `defineEventHandler` 委托 `testUserProvider`，避免在外部网络探活期间长期占用 `defineV2Handler` 托管的数据库连接。
import { defineEventHandler } from 'h3';
import { testUserProvider } from '~/server/services/ai/user-provider';

export default defineEventHandler(testUserProvider);
