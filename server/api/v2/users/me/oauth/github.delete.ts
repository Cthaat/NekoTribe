// DELETE /api/v2/users/me/oauth/github 路由入口：解绑当前登录用户已关联的 GitHub OAuth 账号。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2DeleteGitHubLink` 在用户行锁事务内防锁死校验（须至少保留一种登录方式）后解绑。
import { v2DeleteGitHubLink } from '~/server/services/v2/github-oauth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2DeleteGitHubLink));
