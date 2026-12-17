// GET /api/v2/groups/invite-codes/:code
// 查询指定群组邀请码的预览详情（返回目标群组与邀请人摘要供入群确认页展示）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2InviteCodeInfo` 禁用缓存、校验登录态并核验邀请码唯一有效且群组活跃。
import { v2InviteCodeInfo } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2InviteCodeInfo);
