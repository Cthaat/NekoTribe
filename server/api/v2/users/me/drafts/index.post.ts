// POST /api/v2/users/me/drafts 路由入口：新建一条归属当前登录用户的普通帖或群组帖草稿。
// 通过 `defineV2Handler` 托管连接，以 `'create'` 动作委托 `v2PostDraftRequest` 校验范围白名单字段并持久化。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'create'));
