// GET /api/v2/users/me/ai-provider 路由入口：读取当前用户的个人 AI 提供方脱敏配置态及部署可用预设列表（绝不返回密钥）。
// 使用 `defineEventHandler` 委托 `readUserProvider`，当部署未配置主密钥时可免申请数据库连接直接返回不可用视图。
import { defineEventHandler } from 'h3';
import { readUserProvider } from '~/server/services/ai/user-provider';

export default defineEventHandler(readUserProvider);
