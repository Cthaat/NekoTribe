import { defineNitroPlugin } from '#imports';
import { searchDraftRoutes } from '../../../config/search-draft';
import { bindSearchRequest } from '../../utils/global-search-context';
import { loadCursorKey } from '../../services/v2/global-search/protocol';

export default defineNitroPlugin(app => {
  const key = loadCursorKey(process.env.SEARCH_CURSOR_KEY_B64URL);
  app.hooks.hook('request', event => {
    const path = (event.node.req.url ?? '').split('?',1)[0]?.replace(/\/+$/, '');
    if (searchDraftRoutes.some(op => op.route === path && op.method === event.method.toLowerCase())) {
      bindSearchRequest(event, key);
    }
  });
});
