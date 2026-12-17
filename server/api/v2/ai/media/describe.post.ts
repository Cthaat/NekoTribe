// POST /api/v2/ai/media/describe AI 视觉媒体内容描述生成接口：
// 直接注册 H3 处理器并委托至 `vision-media.describeMedia`，
// 由下游服务负责鉴权、媒体参数解析、视觉模型调用及缓存/错误处理。

import { defineEventHandler } from 'h3';
import { describeMedia } from '~/server/services/ai/vision-media';

export default defineEventHandler(describeMedia);
