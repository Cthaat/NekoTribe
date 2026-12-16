/**
 * 客户端导航 Tab 转场方向追踪插件。
 *
 * 职责与核心流程：
 * - 将 Nuxt Router 实例接入 `useTabTransitionDirection`，根据主导航索引变化自动判定前进/后退动效方向；
 * - 在 Vue 应用卸载及 Vite HMR 热更新销毁阶段执行注销函数，避免路由钩子重复挂载。
 */
export default defineNuxtPlugin(app => {
  // 注册路由前后置守卫以追踪 Tab 切换方向，返回清理句柄
  const unregister = useTabTransitionDirection(useRouter());
  app.vueApp.onUnmount(unregister);
  if (import.meta.hot) import.meta.hot.dispose(unregister);
});
