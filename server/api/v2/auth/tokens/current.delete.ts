// DELETE /api/v2/auth/tokens/current 注销当前登录会话（退出登录）接口：
// 经 `defineV2Handler` 托管 Oracle 连接与日志，
// 委托 `v2LogoutCurrent` 吊销当前令牌对应的会话并清理认证状态。

import { v2LogoutCurrent } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2LogoutCurrent);
