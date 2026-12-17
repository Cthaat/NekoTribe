// GET /api/v2/integrations/sentiment-flow/stats/overview
// 已下线的情感分析统计总览端点。
// 直接复用 `retiredSentimentOperation`，统一返回 HTTP 410 Gone（业务码 41001）并设置 `Cache-Control: private, no-store`。
import { retiredSentimentOperation } from '~/server/utils/sentiment-retirement';

export default retiredSentimentOperation;
