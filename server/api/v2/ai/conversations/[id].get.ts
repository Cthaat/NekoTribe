// GET /api/v2/ai/conversations/:id 获取单个 AI 会话详情接口：
// 经 `privateAiHandler` 强制禁止缓存、托管 Oracle 连接并执行安全错误脱敏，
// 鉴权、会话 ID 校验与详情查询逻辑委托给 `conversation-http.read`。

import { read } from '~/server/services/ai/conversation-http';
import { privateAiHandler } from '~/server/services/ai/private-http';
export default privateAiHandler(read);
