// PATCH /api/v2/auth/tokens/current 刷新当前访问令牌接口：
// 经 `defineV2Handler` 托管 Oracle 连接与请求日志，
// 委托 `v2RefreshCurrentToken` 核验当前刷新会话并签发新的访问令牌。

import { v2RefreshCurrentToken } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2RefreshCurrentToken);
