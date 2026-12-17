// PUT /api/v2/chat/direct-conversations/:conversation_id/read-status 更新私聊会话已读状态接口：
// 经 `defineV2Handler` 托管 Oracle 连接后委托 `v2SetDirectChatStatus`，
// 由下游核验会话参与者身份并更新当前用户的最新已读消息位点。

import { v2SetDirectChatStatus } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2SetDirectChatStatus);
