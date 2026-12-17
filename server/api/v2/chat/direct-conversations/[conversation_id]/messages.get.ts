// GET /api/v2/chat/direct-conversations/:conversation_id/messages 分页获取私聊会话消息接口：
// 经 `defineV2Handler` 托管连接并设置 `private, no-store` 防止私密聊天记录被缓存，
// 严格校验 `:conversation_id` 为安全正整数后委托 `v2ListDirectMessages`。

import { setResponseHeader } from 'h3';
import { v2ListDirectMessages } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验私聊会话 ID 为无前导零的安全正整数，非法直接返回 400
  const raw = v2RouterParam(event, 'conversation_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) {
    v2BadRequest('conversation_id 参数错误');
  }
  return v2ListDirectMessages(event, connection, id);
});
