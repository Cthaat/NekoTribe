// 全局搜索草稿功能（#230）的 Nitro 路由表配置。
// 由 nuxt.config.ts 在启用 NEKO_NUXT_SEARCH_DRAFT 时读取，并映射为 server/handlers/global-search/<entry>.ts 处理器。

// Register these Nitro handlers only in an explicitly requested 230 development build.
// 声明全局搜索、搜索建议、热门趋势以及当前用户搜索历史查询/清空对应的 v2 API 路由元信息。
export const searchDraftRoutes = [
  { route: '/api/v2/search', method: 'get', entry: 'search' },
  { route: '/api/v2/search/suggestions', method: 'get', entry: 'suggestions' },
  { route: '/api/v2/search/trending', method: 'get', entry: 'trending' },
  { route: '/api/v2/users/me/search-history', method: 'get', entry: 'history' },
  { route: '/api/v2/users/me/search-history', method: 'delete', entry: 'delete-history' }
] as const;
