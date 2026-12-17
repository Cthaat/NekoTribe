// GET /api/v2/ai/conversations/:id/messages 获取指定 AI 会话的消息列表接口：
// 通过 `privateAiHandler` 附加 `Cache-Control: private, no-store`、Oracle 连接托管与 `safeAuthEntry` 错误清洗，
// 鉴权、会话归属验证与分页读取逻辑委托给 `conversation-http.list`。

import { list } from '~/server/services/ai/conversation-http';
import { privateAiHandler } from '~/server/services/ai/private-http';
export default privateAiHandler(list);
