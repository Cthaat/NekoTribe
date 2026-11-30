export const translationDraftPath = '/api/v2/ai/translate';

export function translationDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_B23_TRANSLATION_DRAFT === '1';
}

export function isTranslationDraftRequest(method: string, pathname: string): boolean {
  return method === 'POST' && pathname.replace(/\/+$/, '') === translationDraftPath && translationDraftEnabled();
}
