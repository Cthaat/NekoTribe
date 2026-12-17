// GET /api/v2/integrations/sentiment-flow/config
// 情感分析模块下线后的配置探测端点，向前端下发静态停用状态契约以关闭相关功能入口。
// 直接复用 `retiredSentimentConfig`，返回 HTTP 200（`Cache-Control: private, no-store`）。
import { retiredSentimentConfig } from '~/server/utils/sentiment-retirement';

export default retiredSentimentConfig;
