// POST /api/v2/groups/invites/:invite_id/responses
// 接受或拒绝定向群组邀请（请求体布尔字段 `accept`）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2RespondInvite` 按“先锁群组、再锁邀请”顺序防死锁并原子更新邀请与成员记录。
import { v2RespondInvite } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2RespondInvite);
