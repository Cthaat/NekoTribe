// PATCH /api/v2/chat/messages/:message_id 编辑群聊频道消息接口：
// 经 `defineV2Handler` 托管连接并设置 `private, no-store`，
// 严格校验 `:message_id` 为安全正整数后委托 `v2UpdateChatMessage` 完成作者鉴权与内容更新。

import { setResponseHeader } from 'h3';
import { v2UpdateChatMessage } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验消息 ID 为无前导零的安全正整数
  const raw = v2RouterParam(event, 'message_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2UpdateChatMessage(event, connection, id);
});
