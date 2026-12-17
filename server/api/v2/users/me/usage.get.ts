// GET /api/v2/users/me/usage 路由入口：查询当前登录用户的 AI 模型配额、媒体存储占用与 AI 历史会话数概览。
// 使用 `defineEventHandler` 委托 `getAccountUsage`，以便先读取 Redis 配额再按需打开 Oracle 连接并包裹 `safeV2Action`。
import { defineEventHandler } from 'h3';
import { getAccountUsage } from '~/server/services/v2/account-resources';

export default defineEventHandler(getAccountUsage);
