// GET /api/v2/users/me/oauth/github 路由入口：查询当前登录用户的 GitHub OAuth 绑定状态及摘要。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，直接委托 `v2GetGitHubLink`（服务内设置 `private, no-store`）。
import { v2GetGitHubLink } from '~/server/services/v2/github-oauth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2GetGitHubLink));
