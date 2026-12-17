// GET /api/v2/chat/groups/:id/members 获取指定聊天群组的成员列表接口：
// 经 `defineV2Handler` 托管连接并禁止缓存，
// 严格校验群组 `:id` 为安全正整数后委托 `v2ListChatMembers` 返回成员身份与在线/禁言信息。

import { setResponseHeader } from 'h3';
import { v2ListChatMembers } from '~/server/services/v2/chat';
import {
  defineV2Handler,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 严格校验规范正整数群组 ID，避免非法参数进入服务层
  const raw = v2RouterParam(event, 'id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2ListChatMembers(event, connection, id);
});
