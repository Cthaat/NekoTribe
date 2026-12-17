// GET /api/v2/moderation/ai/operations
// 审核管理员查询 AI 运维总览（模型探活状态、反馈准确率、技能注册表、全局配额与知识库向量索引状态）。
// 使用原生 `defineEventHandler` 委托 `readAiOperations`，先在短数据库连接内校验审核权限并读取库内统计，释放连接后再并发探测外部服务。
import { defineEventHandler } from 'h3';
import { readAiOperations } from '~/server/services/ai/operations';

export default defineEventHandler(readAiOperations);
