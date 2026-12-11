// Register these Nitro handlers only in an explicitly requested 230 development build.
export const searchDraftRoutes = [
  { route: '/api/v2/search', method: 'get', entry: 'search' },
  { route: '/api/v2/search/suggestions', method: 'get', entry: 'suggestions' },
  { route: '/api/v2/search/trending', method: 'get', entry: 'trending' },
  { route: '/api/v2/users/me/search-history', method: 'get', entry: 'history' },
  { route: '/api/v2/users/me/search-history', method: 'delete', entry: 'delete-history' }
] as const;
