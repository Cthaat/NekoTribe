/**
 * Nuxt 应用实例类型扩展（app/composables/api.d.ts）
 * 职责：为 `#app` 的 `NuxtApp` 接口声明自定义注入的 `$api`（ofetch 实例）类型，
 * 确保全站插件与组合式函数访问 `useNuxtApp().$api` 时具备完整类型提示。
 */
import { ofetch } from 'ofetch';

declare module '#app' {
  interface NuxtApp {
    /** 全局注入的 ofetch 请求实例 */
    $api: typeof ofetch;
  }
}

export {};
