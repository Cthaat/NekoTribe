// PUT /api/v2/users/me/ai-provider 路由入口：新增或更新当前用户的个人 AI 提供方配置并加密保存 API Key。
// 使用 `defineEventHandler` 委托 `saveUserProvider`，由下游自行执行有界请求体解析、鉴权、主密钥封存与用户行锁事务写入。
import { defineEventHandler } from 'h3';
import { saveUserProvider } from '~/server/services/ai/user-provider';

export default defineEventHandler(saveUserProvider);
