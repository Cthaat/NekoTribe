// GET /api/v2/integrations/sentiment-flow/admin/users
// 已下线的情感分析管理员用户列表端点（保留路由以兼容旧客户端探测）。
// 直接复用 `retiredSentimentOperation`，统一返回 HTTP 410 Gone（业务码 41001）并设置 `Cache-Control: private, no-store`。
import { retiredSentimentOperation } from '~/server/utils/sentiment-retirement';

export default retiredSentimentOperation;
