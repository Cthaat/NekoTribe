// POST /api/v2/groups
// 创建新群组（请求体含必填 `name`、群组配置字段及可选 `tags`）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2CreateGroup` 禁用缓存、校验登录态与入参后建群并授予创建者群主角色。
import { v2CreateGroup } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2CreateGroup);
