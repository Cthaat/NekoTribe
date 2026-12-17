// PUT /api/v2/chat/channels/:channel_id/mute-status 更新当前用户的群聊频道静音/免打扰状态接口：
// 经 `defineV2Handler` 托管连接并设置 `private, no-store`，
// 严格校验 `:channel_id` 为安全正整数后委托 `v2SetChatChannelMuteStatus`。

import { setResponseHeader } from 'h3';
import { v2SetChatChannelMuteStatus } from '~/server/services/v2/chat';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验频道 ID 为规范正整数后再交给下游写入静音偏好
  const raw = v2RouterParam(event, 'channel_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2SetChatChannelMuteStatus(event, connection, id);
});
