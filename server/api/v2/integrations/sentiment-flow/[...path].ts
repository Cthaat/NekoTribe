// ALL /api/v2/integrations/sentiment-flow/**
// 情感分析集成命名空间的通配兜底路由，拦截模块下线后一切未匹配的子路径。
// 直接复用 `unknownSentimentOperation`，返回 HTTP 404（业务码 40404）并设置 `Cache-Control: private, no-store`。
import { unknownSentimentOperation } from '~/server/utils/sentiment-retirement';

export default unknownSentimentOperation;
