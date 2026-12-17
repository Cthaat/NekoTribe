// GET /api/v2/users/me/drafts 路由入口：分页查询当前登录用户的帖子与群组帖草稿列表（含定时发布状态）。
// 通过 `defineV2Handler` 托管连接，以 `'list'` 动作委托 `v2PostDraftRequest` 执行鉴权、schema 检查与 CLOB 反序列化。
import { v2PostDraftRequest } from '~/server/services/v2/post-drafts';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2PostDraftRequest(event, connection, 'list'));
