// POST /api/v2/auth/oauth/github/login/flows/:flow_id/complete 完成 GitHub OAuth 登录流程接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并脱敏错误，
// 以 `'login'` 模式委托至 `v2CompleteGitHubOAuth`，核验 `:flow_id` 对应的回调票据并签发登录态。

import { v2CompleteGitHubOAuth } from '~/server/services/v2/github-oauth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2CompleteGitHubOAuth(event, connection, 'login')));
