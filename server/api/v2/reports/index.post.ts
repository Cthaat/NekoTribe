// POST /api/v2/reports 路由入口：提交针对帖子、评论或用户等目标的违规举报。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2CreateReport` 完成白名单参数校验、
// 同参数幂等复用、异参数 409 冲突拦截及审核案件自动建档。
import { v2CreateReport } from '~/server/services/v2/moderation-reports';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2CreateReport));
