// POST /api/v2/chat/channels/:channel_id/messages 向指定群聊频道发送消息接口：
// 经 `defineV2Handler` 托管连接并禁用缓存，
// 严格校验 `:channel_id` 为安全正整数后委托 `v2CreateChatMessage` 校验群成员/禁言状态并落库消息。

import { setResponseHeader } from 'h3';
import { v2CreateChatMessage } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 严格校验规范正整数频道 ID，不合法直接拒绝
  const raw = v2RouterParam(event, 'channel_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2CreateChatMessage(event, connection, id);
});
