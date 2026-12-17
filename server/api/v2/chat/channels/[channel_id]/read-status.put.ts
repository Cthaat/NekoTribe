// PUT /api/v2/chat/channels/:channel_id/read-status 更新指定群聊频道已读游标接口：
// 经 `defineV2Handler` 托管连接并禁止缓存，
// 严格校验 `:channel_id` 为安全正整数后委托 `v2SetChatReadStatus` 持久化最新已读位置。

import { setResponseHeader } from 'h3';
import { v2SetChatReadStatus } from '~/server/services/v2/chat';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验频道 ID 为无前导零的安全正整数
  const raw = v2RouterParam(event, 'channel_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2SetChatReadStatus(event, connection, id);
});
