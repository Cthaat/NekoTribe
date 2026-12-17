// POST /api/v2/chat/direct-conversations/:conversation_id/messages/:message_id/reactions 添加私聊消息表情回应接口：
// 经 `defineV2Handler` 托管 Oracle 连接，以 `true`（添加回应）调用 `v2SetDirectReaction`，
// 路由参数解析、参与者校验与幂等写入在下游服务完成。

import { v2SetDirectReaction } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2SetDirectReaction(event, connection, true));
