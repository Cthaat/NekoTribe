// DELETE /api/v2/groups/:id 删除/解散群组接口：
// 经 `defineV2Handler` 托管 Oracle 连接与写后缓存失效，
// 委托 `v2DeleteGroup` 校验路径参数 `:id`、群主身份与群组状态后执行解散。

import { v2DeleteGroup } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2DeleteGroup);
