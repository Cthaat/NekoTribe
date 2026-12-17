// DELETE /api/v2/chat/direct-conversations/:conversation_id/messages/:message_id/reactions 取消私聊消息表情回应接口：
// 经 `defineV2Handler` 托管 Oracle 连接，以 `false`（移除回应）调用 `v2SetDirectReaction`，
// 路由参数解析、参与者校验与表情合法性验证均在下游完成。

import { v2SetDirectReaction } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2SetDirectReaction(event, connection, false));
