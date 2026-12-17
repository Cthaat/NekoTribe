// POST /api/v2/users/me/drafts/:id/publish 路由入口：手动立即发布当前用户的指定草稿（普通帖或群组帖）。
// 通过 `defineV2Handler` 托管连接，以 `'publish'` 动作委托 `v2PostDraftRequest` 校验发布/禁言权限并原子转为正式帖子。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'publish'));
