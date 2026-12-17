// DELETE /api/v2/users/me/drafts/:id 路由入口：删除当前登录用户指定的帖子或群组帖草稿。
// 通过 `defineV2Handler` 托管连接，以 `'remove'` 动作委托 `v2PostDraftRequest` 完成本人校验与草稿删除。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'remove'));
