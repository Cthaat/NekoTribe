// GET /api/v2/auth/oauth/github/callback GitHub OAuth 授权回调接口：
// 直接使用 H3 `defineEventHandler` 委托至 `v2GitHubCallback`（不套用 `defineV2Handler` 的 JSON 封包与缓存），
// 由下游校验 `state`/`code`、向 GitHub 换取用户身份并输出重定向或回调结果页。

import { defineEventHandler } from 'h3';
import { v2GitHubCallback } from '~/server/services/v2/github-oauth';
export default defineEventHandler(v2GitHubCallback);
