// ALL /api/v2/** 兜底路由处理器：
// 捕获所有未匹配具体接口的 v2 API 请求，返回 HTTP 404 与标准 `V2Response<null>` 错误封包（`code: 40404`），
// 防止未知 API 路径回退到前端 Nuxt SSR HTML 页面。

import { defineEventHandler, setResponseStatus } from 'h3';

/** 对未命中的 v2 API 路径统一返回 404 JSON 响应。 */
export default defineEventHandler(event => {
  setResponseStatus(event, 404, 'API route not found');

  return {
    code: 40404,
    message: 'API route not found',
    data: null,
    meta: null
  } satisfies V2Response<null>;
});
