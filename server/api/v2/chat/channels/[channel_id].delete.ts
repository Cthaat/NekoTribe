// DELETE /api/v2/chat/channels/:channel_id 删除群聊频道接口：
// 经 `defineV2Handler` 托管 Oracle 连接，强制设置 `private, no-store` 禁止缓存，
// 校验 `:channel_id` 为规范正整数后委托 `v2DeleteChatChannel` 执行鉴权、权限核对与删除。

import { setResponseHeader } from 'h3';
import { v2DeleteChatChannel } from '~/server/services/v2/chat';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 严格校验无前导零且在 JS 安全整数范围内的频道 ID，避免多后端间精度或解析不一致
  const raw = v2RouterParam(event, 'channel_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2DeleteChatChannel(event, connection, id);
});
