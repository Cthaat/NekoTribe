/**
 * 基于 `apiFetch` 的 Nuxt `useFetch` 适配器（app/composables/useApiFetch.ts）
 * 职责：保留 Nuxt `useFetch` 的响应式状态、缓存与水合键管理，同时强制通过 `apiFetch`
 * 发送请求，使会话修订号保护、设备头注入与单次 401 刷新重放策略在全站保持一致。
 */
import { useFetch, useNuxtApp } from '#app';
import type { AnyServerRouteMethod, KeysOf, NuxtError, UseFetchOptions } from '#app';
import { apiFetch, type ApiFetchOptions } from './useApi';

type UseApiFetchOptions<T> = UseFetchOptions<T, T, KeysOf<T>, undefined, string, AnyServerRouteMethod>;

/** Nuxt owns reactive data/refresh; apiFetch exclusively owns auth recovery. */
export function useApiFetch<T>(
  path: string,
  options: UseApiFetchOptions<T> = {}
) {
  const app = useNuxtApp();
  // Nuxt useFetch invokes only the callable $fetch contract with this string
  // path and resolved options; raw/create are not exposed by this adapter.
  // 剥离 useFetch 传入的公共 baseURL，交由 apiFetch 按 SSR/CSR 环境动态选择实际后端地址，并在捕获的 Nuxt 上下文中执行
  const guardedFetch = (<TData>(request: string, requestOptions: ApiFetchOptions = {}) => {
    const { baseURL: _publicBase, ...transportOptions } = requestOptions;
    return app.runWithContext(() => apiFetch<TData>(request, transportOptions));
  }) as typeof globalThis.$fetch;

  return useFetch<T, NuxtError<unknown>, string, AnyServerRouteMethod, string, string, T>(path, {
    ...options,
    // Keep Nuxt's hydration key stable while apiFetch selects the transport address.
    baseURL: String(app.$config.public.apiBase ?? ''),
    server: options.server ?? false,
    // A custom transport must not bypass the common identity/recovery policy.
    $fetch: guardedFetch
  });
}
