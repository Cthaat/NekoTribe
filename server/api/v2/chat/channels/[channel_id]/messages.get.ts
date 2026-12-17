// GET /api/v2/chat/channels/:channel_id/messages 分页获取群聊频道消息列表接口：
// 经 `defineV2Handler` 托管连接并强制 `private, no-store` 防止频道消息落入共享缓存，
// 严格校验 `:channel_id` 为安全正整数后委托 `v2ListChatMessages` 查询历史消息。

import { setResponseHeader } from 'h3';
import { v2ListChatMessages } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验频道 ID 为规范正整数，防止畸形参数穿透至查询层
  const raw = v2RouterParam(event, 'channel_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2ListChatMessages(event, connection, id);
});
