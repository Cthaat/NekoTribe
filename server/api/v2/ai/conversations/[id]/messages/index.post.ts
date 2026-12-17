// POST /api/v2/ai/conversations/:id/messages 向指定 AI 会话追加消息接口：
// 通过 `privateAiHandler` 强制禁止缓存、托管数据库连接并执行安全错误脱敏，
// 鉴权、消息参数校验与入库逻辑委托给 `conversation-http.append`。

import { append } from '~/server/services/ai/conversation-http';
import { privateAiHandler } from '~/server/services/ai/private-http';
export default privateAiHandler(append);
