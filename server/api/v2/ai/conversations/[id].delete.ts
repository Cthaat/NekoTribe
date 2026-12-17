// DELETE /api/v2/ai/conversations/:id 删除单个 AI 会话接口：
// 经 `privateAiHandler` 强制设置 `Cache-Control: private, no-store`、托管 Oracle 连接与 `safeAuthEntry` 错误清洗，
// 具体鉴权、路径参数 `:id` 校验与归属删除逻辑委托给 `conversation-http.remove`。

import { remove } from '~/server/services/ai/conversation-http';
import { privateAiHandler } from '~/server/services/ai/private-http';
export default privateAiHandler(remove);
