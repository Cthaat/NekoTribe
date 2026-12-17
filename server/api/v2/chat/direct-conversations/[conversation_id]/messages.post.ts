// POST /api/v2/chat/direct-conversations/:conversation_id/messages 发送私聊消息接口：
// 经 `defineV2Handler` 托管连接并禁止缓存，
// 严格校验 `:conversation_id` 为安全正整数后委托 `v2CreateDirectMessage` 执行参与者鉴权与消息落库。

import { setResponseHeader } from 'h3';
import { v2CreateDirectMessage } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验私聊会话 ID 为无前导零的安全正整数，避免非法参数进入服务层
  const raw = v2RouterParam(event, 'conversation_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) {
    v2BadRequest('conversation_id 参数错误');
  }
  return v2CreateDirectMessage(event, connection, id);
});
