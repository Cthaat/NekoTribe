// B32 公开 Open Graph（OG）元数据路由处理器（GET /api/v2/public/og-meta）。
// 职责：作为 Nitro 路由薄适配层，直接将请求委托给 `handleOgMetaEvent` 完成 B3.2 特性开关检查、
// 公开可见性过滤、分域强 ETag 计算及匿名 304 条件缓存 / 带凭据请求 `private, no-store` 隔离。
import { defineEventHandler } from 'h3';
import { handleOgMetaEvent } from '../../services/b32/og-etag';

export default defineEventHandler(event => handleOgMetaEvent(event));
