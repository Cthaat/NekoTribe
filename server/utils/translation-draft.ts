export const translationDraftPath = '/api/v2/ai/translate';
export const postSummaryDraftPath = '/api/v2/ai/posts/{id}/summarize';

export function postSummaryDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_POST_SUMMARY_DRAFT === '1';
}

export function translationDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_TRANSLATION_DRAFT === '1';
}

export function b23AiRequestTemplate(method: string, pathname: string): string | null {
  if (method !== 'POST') return null;
  const path = pathname.replace(/\/+$/, '');
  if (translationDraftEnabled() && path === translationDraftPath) return translationDraftPath;
  if (postSummaryDraftEnabled() && /^\/api\/v2\/ai\/posts\/[^/]+\/summarize$/.test(path)) return postSummaryDraftPath;
  return null;
}
