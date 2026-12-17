// GET /api/v2/chat/groups 获取当前用户可见的聊天群组列表接口：
// 经 `defineV2Handler` 托管 Oracle 连接，设置 `Cache-Control: private, no-store` 避免私密群列表被缓存，
// 具体鉴权与成员群组查询委托给 `v2ListChatGroups`。

import { setResponseHeader } from 'h3';
import { v2ListChatGroups } from '~/server/services/v2/chat';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2ListChatGroups(event, connection);
});
