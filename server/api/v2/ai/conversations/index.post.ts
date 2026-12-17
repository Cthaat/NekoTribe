// POST /api/v2/ai/conversations 创建新 AI 会话接口：
// 经 `privateAiHandler` 附加 `Cache-Control: private, no-store`、Oracle 连接托管与安全错误清洗，
// 鉴权、会话用途/群组参数校验与建档逻辑委托给 `conversation-http.create`。

import { create } from '~/server/services/ai/conversation-http';
import { privateAiHandler } from '~/server/services/ai/private-http';
export default privateAiHandler(create);
