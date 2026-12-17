// DELETE /api/v2/users/me/ai-provider 路由入口：删除当前用户的个人 AI 提供方配置与密文凭据。
// 直接使用 `defineEventHandler` 委托 `deleteUserProvider`，由服务内部自管 `private, no-store`、鉴权、`safeV2Action` 与按需数据库连接。
import { defineEventHandler } from 'h3';
import { deleteUserProvider } from '~/server/services/ai/user-provider';

export default defineEventHandler(deleteUserProvider);
