// PATCH /api/v2/chat/channels/:channel_id 更新群聊频道元数据接口：
// 经 `defineV2Handler` 托管 Oracle 连接并禁用缓存，
// 严格校验 `:channel_id` 为安全正整数后委托 `v2UpdateChatChannel` 执行权限检查与更新。

import { setResponseHeader } from 'h3';
import { v2UpdateChatChannel } from '~/server/services/v2/chat';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 仅接受无前导零的安全正整数频道 ID，非法输入立即返回 400
  const raw = v2RouterParam(event, 'channel_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2UpdateChatChannel(event, connection, id);
});
