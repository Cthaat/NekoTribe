// middleware/auth.ts
/**
 * 全局登录态路由守卫中间件（Nuxt global route middleware）。
 *
 * 职责与核心流程：
 * - 放行登录页及认证白名单路由（兼容 i18n 路由名前缀）；
 * - 拦截未登录用户访问受保护页面，在客户端给出跳转提示并以 replace 方式重定向至当前语言的登录页；
 * - 若拦截发生在 Token 静默刷新窗口（`isRefreshingToken`），暂时放行等待刷新流程接管，避免误踢回登录页；
 * - 若目标路由为群组邀请落地页，提取并归一化邀请码透传至登录页查询参数 `code`，供登录后继续处理邀请。
 */
import { usePreferenceStore } from '~/stores/user';
import { toast } from 'vue-sonner';
import { normalizeGroupInviteCode } from '~/utils/group-invite';

export default defineNuxtRouteMiddleware((to, from) => {
  const preferenceStore = usePreferenceStore();
  const localePath = useLocalePath();
  const { t } = useAppLocaleController();

  // 认证相关白名单路由前缀（结合 Nuxt i18n 后实际路由名可能带有 ___zh / ___en 等语言后缀）
  const AUTH_ROUTE_NAMES = [
    'auth-login',
    'auth-sign-up',
    'auth-forgot-password',
    'auth-terms'
  ];

  // 如果目标已经是登录页，直接放行
  if (to.name === 'auth-login') {
    return; // 什么都不做，让导航继续
  }

  // 通过前缀匹配判断目标路由是否属于认证公开页，兼容多语言路由命名规则
  const isAuthRoute = AUTH_ROUTE_NAMES.some(routeName =>
    (to.name as string)?.startsWith(routeName)
  );

  // ✨ 2. 你的原始逻辑保持不变
  //    判断条件：
  //    a. 检查目标路由的名称是否不在白名单中
  //    b. 检查用户是否未登录
  //    c. 确保不在刷新token过程中（避免干扰token刷新）
  if (!isAuthRoute && !preferenceStore.isLoggedIn) {
    // 如果正在刷新token，暂时不跳转，等待刷新完成
    if (preferenceStore.isRefreshingToken) {
      return;
    }

    // 仅在客户端弹出轻量提示，避免 SSR 阶段调用浏览器 toast API
    if (import.meta.client) {
      toast.error(t('middleware.login.redirecting'));
    }

    const loginPath = localePath('auth-login');

    // ✨ 3. 增加一个判断，避免在已经前往登录页时再次重定向
    //    这是一个额外的保险措施。
    if (to.fullPath !== loginPath) {
      // 若来自群组邀请页，归一化邀请码后拼入登录页 query，便于登录完成自动回到邀请流程
      const invite = String(to.name ?? '').startsWith('groups-invite-code')
        ? normalizeGroupInviteCode(to.params.code)
        : null;
      if (invite) return navigateTo({ path: loginPath, query: { code: invite } }, { replace: true });
      return navigateTo(loginPath, { replace: true });
    }
  }
});
