// POST /api/v2/chat/groups/:id/channels 在指定聊天群组下创建新频道接口：
// 经 `defineV2Handler` 托管连接并设置 `private, no-store`，
// 严格校验群组 `:id` 为安全正整数后委托 `v2CreateChatChannel` 完成管理员权限校验与建档。

import { setResponseHeader } from 'h3';
import { v2CreateChatChannel } from '~/server/services/v2/chat';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 校验群组 ID 为无前导零的安全正整数
  const raw = v2RouterParam(event, 'id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2CreateChatChannel(event, connection, id);
});
