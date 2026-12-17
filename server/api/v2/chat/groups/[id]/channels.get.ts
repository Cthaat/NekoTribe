// GET /api/v2/chat/groups/:id/channels 获取指定聊天群组的频道列表接口：
// 经 `defineV2Handler` 托管连接并强制禁止缓存，
// 严格校验群组 `:id` 为无前导零的安全正整数后委托 `v2ListChatChannels`。

import { setResponseHeader } from 'h3';
import { v2ListChatChannels } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 严格校验规范正整数群组 ID，不合法直接返回 400
  const raw = v2RouterParam(event, 'id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2ListChatChannels(event, connection, id);
});
