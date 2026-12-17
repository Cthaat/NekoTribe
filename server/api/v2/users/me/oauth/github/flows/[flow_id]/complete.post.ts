// POST /api/v2/users/me/oauth/github/flows/:flow_id/complete 路由入口：轮询并完成 GitHub 账号绑定流程。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传 `purpose = 'link'` 委托 `v2CompleteGitHubOAuth`
// 核验 `flow_key` 与归属会话，回调未到达时返回 `pending`，已核验则消费一次性流程并写入账号绑定。
import { v2CompleteGitHubOAuth } from '~/server/services/v2/github-oauth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2CompleteGitHubOAuth(event, connection, 'link')));
