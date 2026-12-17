// PATCH /api/v2/groups/:id 更新群组资料与配置接口：
// 经 `defineV2Handler` 托管 Oracle 连接与写后响应缓存失效，
// 委托 `v2PatchGroup` 校验群管理权限及变更字段并持久化更新。

import { v2PatchGroup } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2PatchGroup);
