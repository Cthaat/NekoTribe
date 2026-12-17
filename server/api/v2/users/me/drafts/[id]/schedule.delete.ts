// DELETE /api/v2/users/me/drafts/:id/schedule 路由入口：取消当前用户指定草稿的定时发布计划，使其退回普通草稿态。
// 通过 `defineV2Handler` 托管连接，以 `'unschedule'` 动作委托 `v2PostDraftRequest` 处理。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'unschedule'));
