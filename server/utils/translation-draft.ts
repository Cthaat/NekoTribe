// B23 草案期 AI 与群组知识文档路由模板及特性开关模块：
// 定义翻译、帖子摘要、频道摘要及群组知识文档的规范路径模板，并通过环境变量提供默认开启的灰度开关，
// 供接口守卫、可观测性指标注册与限流/日志模板归一化共用。

/** B23 各草案端点的规范 OpenAPI 风格路径模板常量。 */
export const translationDraftPath = '/api/v2/ai/translate';
export const postSummaryDraftPath = '/api/v2/ai/posts/{id}/summarize';
export const channelDigestDraftPath = '/api/v2/ai/chat/channels/{id}/digest';
export const groupDocsDraftPath = '/api/v2/groups/{id}/knowledge-docs';
export const groupDocDraftPath = '/api/v2/groups/{id}/knowledge-docs/{doc_id}';

/** 群组知识文档接口开关：未显式设为 `'0'` 时默认启用。 */
export function groupDocsDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_GROUP_DOCS_DRAFT !== '0';
}

/** 聊天频道摘要接口开关：未显式设为 `'0'` 时默认启用。 */
export function channelDigestDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_CHANNEL_DIGEST_DRAFT !== '0';
}

/** 帖子摘要接口开关：未显式设为 `'0'` 时默认启用。 */
export function postSummaryDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_POST_SUMMARY_DRAFT !== '0';
}

/** 文本翻译接口开关：未显式设为 `'0'` 时默认启用。 */
export function translationDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_TRANSLATION_DRAFT !== '0';
}

/**
 * 将具体的 HTTP 方法与请求路径匹配到已启用的 B23 草案路径模板；
 * 若对应特性开关已关闭或路径/方法不匹配，则返回 `null`。
 */
export function b23RequestTemplate(method: string, pathname: string): string | null {
  // 剥离路径末尾多余斜杠以保证正则与等值比对一致
  const path = pathname.replace(/\/+$/, '');
  if (groupDocsDraftEnabled()) {
    if ((method === 'GET' || method === 'POST') && /^\/api\/v2\/groups\/[^/]+\/knowledge-docs$/.test(path)) {
      return groupDocsDraftPath;
    }
    if ((method === 'GET' || method === 'PATCH' || method === 'DELETE') &&
        /^\/api\/v2\/groups\/[^/]+\/knowledge-docs\/[^/]+$/.test(path)) return groupDocDraftPath;
  }
  // 其余 AI 推理类草案接口（翻译、帖子摘要、频道摘要）仅允许 POST
  if (method !== 'POST') return null;
  if (translationDraftEnabled() && path === translationDraftPath) return translationDraftPath;
  if (postSummaryDraftEnabled() && /^\/api\/v2\/ai\/posts\/[^/]+\/summarize$/.test(path)) return postSummaryDraftPath;
  if (channelDigestDraftEnabled() && /^\/api\/v2\/ai\/chat\/channels\/[^/]+\/digest$/.test(path)) return channelDigestDraftPath;
  return null;
}
