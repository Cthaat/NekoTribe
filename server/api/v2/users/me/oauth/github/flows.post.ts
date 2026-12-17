// POST /api/v2/users/me/oauth/github/flows 路由入口：为当前已登录账号发起 GitHub OAuth 绑定流程。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传 `purpose = 'link'` 委托 `v2StartGitHubOAuth`，
// 将一次性授权流程绑定到当前 `userId` 与 `sessionId` 并返回 `flow_id`/`flow_key` 及 GitHub 授权跳转地址。
import { v2StartGitHubOAuth } from '~/server/services/v2/github-oauth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2StartGitHubOAuth(event, connection, 'link')));
