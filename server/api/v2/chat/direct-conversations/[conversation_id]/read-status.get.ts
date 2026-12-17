// GET /api/v2/chat/direct-conversations/:conversation_id/read-status 查询私聊会话已读状态接口：
// 经 `defineV2Handler` 托管 Oracle 连接与响应封装后委托 `v2ReadDirectChatStatus`，
// 由下游核验会话参与者身份并读取双方已读游标。

import { v2ReadDirectChatStatus } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2ReadDirectChatStatus);
