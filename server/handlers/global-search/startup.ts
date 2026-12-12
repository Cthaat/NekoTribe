import { defineNitroPlugin } from '#imports';
import { searchDraftRoutes } from '../../../config/search-draft';
import { bindSearchRequest } from '../../utils/global-search-context';
import { loadCursorKey } from '../../services/v2/global-search/protocol';

/**
 * Resolves the HMAC cursor key for global search startup.
 * Returns null when global search is disabled or left unconfigured without an explicit override.
 */
export function resolveStartupCursorKey(env: Record<string, string | undefined>): Buffer | null {
  const draft = env.NEKO_NUXT_SEARCH_DRAFT;
  if (draft === '0' || draft === 'false') return null;
  if (!env.SEARCH_CURSOR_KEY_B64URL && draft !== '1' && draft !== 'true') {
    return null;
  }
  return loadCursorKey(env.SEARCH_CURSOR_KEY_B64URL);
}

export default defineNitroPlugin(app => {
  const key = resolveStartupCursorKey(process.env);
  if (!key) {
    const draft = process.env.NEKO_NUXT_SEARCH_DRAFT;
    if (draft !== '0' && draft !== 'false') {
      console.warn('[global-search] SEARCH_CURSOR_KEY_B64URL not set; global search routes stay unavailable until configured.');
    }
    return;
  }
  app.hooks.hook('request', event => {
    const path = (event.node.req.url ?? '').split('?',1)[0]?.replace(/\/+$/, '');
    if (searchDraftRoutes.some(op => op.route === path && op.method === event.method.toLowerCase())) {
      bindSearchRequest(event, key);
    }
  });
});
