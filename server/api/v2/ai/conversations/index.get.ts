// GET /api/v2/ai/conversations 获取当前登录用户的 AI 会话列表接口：
// 经 `privateAiHandler` 强制禁止缓存、托管数据库连接并执行 `safeAuthEntry` 错误清洗，
// 会话筛选与分页查询逻辑委托给 `conversation-http.listOwned`。

import { listOwned } from '~/server/services/ai/conversation-http';
import { privateAiHandler } from '~/server/services/ai/private-http';
export default privateAiHandler(listOwned);
