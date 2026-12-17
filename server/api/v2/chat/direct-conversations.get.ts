// GET /api/v2/chat/direct-conversations 获取当前用户的私聊会话列表接口：
// 经 `defineV2Handler` 托管连接，强制 `Cache-Control: private, no-store` 隔离用户隐私会话，
// 鉴权与会话摘要查询委托至 `v2ListDirectConversations`。

import { setResponseHeader } from 'h3';
import { v2ListDirectConversations } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2ListDirectConversations(event, connection);
});
