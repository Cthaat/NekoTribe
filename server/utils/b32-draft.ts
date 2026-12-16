/**
 * B32 功能（公开 OpenGraph 元数据接口）的 Nitro 路由动态注册器。
 * 供 `nuxt.config.ts` 按 `NUXT_B32_ENABLE` 环境变量决定是否挂载 `/api/v2/public/og-meta` 处理器。
 */
import { fileURLToPath } from 'node:url';

/**
 * 返回 B32 公开 OG 元数据接口的 Nitro 路由定义；
 * 当 `NUXT_B32_ENABLE === '0'` 时返回空数组禁用路由，否则统一输出 `/` 分隔的 handler 路径。
 */
export function b32OgNitroHandlers(baseUrl: string | URL) {
  if (process.env.NUXT_B32_ENABLE === '0') return [];
  return [
    {
      route: '/api/v2/public/og-meta',
      method: 'get' as const,
      handler: fileURLToPath(new URL('./server/handlers/b32/og-meta.get.ts', baseUrl)).replace(/\\/g, '/')
    }
  ];
}
