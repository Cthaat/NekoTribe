// POST /api/v2/recommendations/feedback 路由入口：提交用户对推荐内容的负向或偏好反馈。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2RecommendationFeedback` 兼容新旧载荷格式、
// 校验目标可见性并在事务内幂等落库。
import { v2RecommendationFeedback } from '~/server/services/v2/recommendation-feedback';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2RecommendationFeedback));
