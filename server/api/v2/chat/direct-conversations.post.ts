// POST /api/v2/chat/direct-conversations 创建或复用私聊会话接口：
// 经 `defineV2Handler` 托管连接并禁止响应缓存，
// 委托 `v2CreateDirectConversation` 校验登录态、目标用户与屏蔽关系后返回私聊会话记录。

import { setResponseHeader } from 'h3';
import { v2CreateDirectConversation } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2CreateDirectConversation(event, connection);
});
