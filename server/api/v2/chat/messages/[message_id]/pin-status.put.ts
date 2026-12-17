// PUT /api/v2/chat/messages/:message_id/pin-status 设置群聊消息置顶状态接口：
// 经 `defineV2Handler` 托管连接并禁止缓存，
// 严格校验 `:message_id` 为安全正整数后委托 `v2SetChatMessagePinStatus` 完成管理权限检查与置顶变更。

import { setResponseHeader } from 'h3';
import { v2SetChatMessagePinStatus } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验消息 ID 为规范正整数，防止畸形标识进入服务层
  const raw = v2RouterParam(event, 'message_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2SetChatMessagePinStatus(event, connection, id);
});
