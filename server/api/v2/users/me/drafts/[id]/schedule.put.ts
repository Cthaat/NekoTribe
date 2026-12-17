// PUT /api/v2/users/me/drafts/:id/schedule 路由入口：为当前用户的指定草稿设置或修改定时发布时间（`scheduled_at`）。
// 通过 `defineV2Handler` 托管连接，以 `'schedule'` 动作委托 `v2PostDraftRequest` 校验带时区的 ISO 时间并更新调度状态。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'schedule'));
