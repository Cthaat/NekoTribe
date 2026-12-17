// PUT /api/v2/users/me/drafts/:id 路由入口：全量更新当前登录用户指定的普通帖或群组帖草稿内容。
// 通过 `defineV2Handler` 托管连接，以 `'edit'` 动作委托 `v2PostDraftRequest` 校验字段白名单、归属并落库。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'edit'));
