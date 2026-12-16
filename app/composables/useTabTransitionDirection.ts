/**
 * 移动端主导航切页方向协调器（app/composables/useTabTransitionDirection.ts）
 * 职责：根据底部 5 个一级标签页的顺序计算路由切换方向（`forward` / `back` / `fade`），
 * 在支持原生 View Transitions API 或开启减少动效偏好时关闭 Vue 内置过渡以避免双层动画，
 * 并在导航完成后将方向写入 `<html data-tab-direction>` 驱动 `tailwind.css` 滑动切页动效。
 */
import type { useRouter } from '#app';

/** 剥离 `/en` / `/zh` 语言前缀后，将路径映射到移动端底部导航顺序索引（0~4，非一级标签返回 -1） */
function tabIndex(path: string) {
  const local = path.replace(/^\/(?:en|zh)(?=\/|$)/, '').replace(/\/$/, '');
  if (!local) return 0;
  if (local === '/groups/discover') return 1;
  if (/^\/user\/[^/]+\/notifications$/.test(local)) return 2;
  if (local === '/chat') return 3;
  if (local === '/account/overview' || /^\/user\/[^/]+\/profile$/.test(local)) return 4;
  return -1;
}

/** 根据来源与目标路径的一级标签索引比较切页方向；非一级页或同页回退为淡入淡出 */
export function tabDirection(from: string, to: string) {
  const a = tabIndex(from), b = tabIndex(to);
  return a < 0 || b < 0 || a === b ? 'fade' : b > a ? 'forward' : 'back';
}

/** 在路由器上挂载前后置守卫管理过渡策略与方向属性，并返回注销函数 */
export function useTabTransitionDirection(router: ReturnType<typeof useRouter>) {
  // 浏览器支持 View Transitions 或用户要求减少动效时关闭 Nuxt/Vue 页面与布局过渡，防止冲突或违反无障碍偏好
  const before = router.beforeEach(to => {
    if (typeof document.startViewTransition === 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      to.meta.pageTransition = false;
      to.meta.layoutTransition = false;
    }
  });
  // 仅在导航未取消/未失败时更新根元素方向标记，供下一次 CSS/ViewTransition 动画读取
  const after = router.afterEach((to, from, failure) => {
    if (!failure) document.documentElement.dataset.tabDirection = tabDirection(from.path, to.path);
  });
  return () => { before(); after(); };
}
