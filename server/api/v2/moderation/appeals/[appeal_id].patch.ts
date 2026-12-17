// PATCH /api/v2/moderation/appeals/:appeal_id
// 审核员处理并裁决指定处罚申诉（校验 `appeal_id`、目标状态及审核员回复）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单底层异常，委托 `v2PatchModerationAppeal` 完成审核鉴权与事务落库。
import { v2PatchModerationAppeal } from '~/server/services/v2/moderation-appeals';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2PatchModerationAppeal));
