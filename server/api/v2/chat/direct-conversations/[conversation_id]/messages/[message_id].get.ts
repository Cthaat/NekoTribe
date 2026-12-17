// GET /api/v2/chat/direct-conversations/:conversation_id/messages/:message_id 获取单条私聊消息接口：
// 经 `defineV2Handler` 托管 Oracle 连接与日志后直接委托 `v2ReadDirectMessage`，
// 路径参数校验、会话参与者鉴权与响应缓存控制由下游服务统一处理。

import { v2ReadDirectMessage } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2ReadDirectMessage);
