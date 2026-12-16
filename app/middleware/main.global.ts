/**
 * 旧版信息流路由兼容重定向中间件（全局生效）。
 *
 * 职责与核心流程：
 * - 拦截路由名以 `tweet-type-user` 开头的旧版路径（兼容 i18n 后缀）；
 * - 将其中的 `home` 与 `trending` 频道类型平滑重定向（replace）到当前语言首页 `index`；
 * - 针对 `trending` 类型保留原有查询参数并补充 `feed=trending`，其余类型交由原页面继续处理。
 */
export default defineNuxtRouteMiddleware(to => {
  // 非目标动态路由直接放行，避免影响其他页面导航
  if (!String(to.name ?? '').startsWith('tweet-type-user')) return;
  const type = to.params.type;
  // 首页与热门流已收口至根首页路由，使用 replace 避免在浏览器历史栈留下失效中间页
  if (type === 'home' || type === 'trending') {
    const localePath = useLocalePath();
    return navigateTo({
      path: localePath('index'),
      query: type === 'trending' ? { ...to.query, feed: 'trending' } : to.query,
    }, { replace: true });
  }
});
