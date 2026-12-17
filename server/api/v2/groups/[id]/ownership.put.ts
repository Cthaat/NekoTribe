// PUT /api/v2/groups/:id/ownership
// 将指定群组的群主身份转让给目标活跃成员（请求体字段 `new_owner_id`）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2TransferOwnership` 在群组行锁下校验现群主身份并原子完成角色切换与审计记录。
import { v2TransferOwnership } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2TransferOwnership);
