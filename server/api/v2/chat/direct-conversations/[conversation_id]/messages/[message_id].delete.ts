// DELETE /api/v2/chat/direct-conversations/:conversation_id/messages/:message_id 删除私聊消息接口：
// 经 `defineV2Handler` 托管连接，同时严格校验 `:conversation_id` 与 `:message_id` 为规范正整数，
// 通过后委托 `v2DeleteDirectMessage` 校验消息归属并执行删除/撤回。

import { v2DeleteDirectMessage } from '~/server/services/v2/chat';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  // 复用严格正整数解析器，按参数名精确反馈具体非法字段的 400 错误
  const id = (name: 'conversation_id' | 'message_id') => {
    const raw = v2RouterParam(event, name);
    const value = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) v2BadRequest(`${name} 参数错误`);
    return value;
  };
  return v2DeleteDirectMessage(event, connection, id('conversation_id'), id('message_id'));
});
