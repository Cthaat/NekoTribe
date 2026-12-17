// POST /api/v2/auth/oauth/github/login/flows 发起 GitHub OAuth 登录流程接口：
// 经 `defineV2Handler` 托管数据库连接与日志、`safeAuthEntry` 清洗认证入口错误，
// 以 `'login'` 模式委托至 `v2StartGitHubOAuth` 创建授权流程状态并返回跳转地址。

import { v2StartGitHubOAuth } from '~/server/services/v2/github-oauth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2StartGitHubOAuth(event, connection, 'login')));
