// DELETE /api/v2/chat/messages/:message_id 删除群聊频道消息接口：
// 经 `defineV2Handler` 托管 Oracle 连接并禁止缓存，
// 严格校验 `:message_id` 为安全正整数后委托 `v2DeleteChatMessage` 执行归属/管理权限校验与删除。

import { setResponseHeader } from 'h3';
import { v2DeleteChatMessage } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 严格校验无前导零的安全正整数消息 ID，非法参数立即返回 400
  const raw = v2RouterParam(event, 'message_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2DeleteChatMessage(event, connection, id);
});
