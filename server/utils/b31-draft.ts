/**
 * B31 功能集（推送订阅、通知偏好、帖子串、关注列表、账号数据导出）的开关与 Nitro 路由注册器。
 * 供 `nuxt.config.ts` 在构建/启动期按环境变量动态挂载服务端路由，并为各 handler 提供统一的运行时闸门与禁缓存头。
 */
import { fileURLToPath } from 'node:url';
import type { H3Event } from 'h3';
import { setResponseHeader } from 'h3';
import { b31NotFound } from '../services/b31/errors';

/** 判断 B31 特性是否启用（默认开启，仅当 `NUXT_B31_ENABLE === '0'` 时关闭） */
export function b31DraftEnabled(): boolean {
  return process.env.NUXT_B31_ENABLE !== '0';
}

/**
 * B31 路由运行时入口守卫：
 * 始终标记响应为 `private, no-store` 以保护用户私有状态，若特性已关闭则立即抛出 404。
 */
export function b31HandlerGate(event: H3Event): void {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!b31DraftEnabled()) b31NotFound();
}

/**
 * 生成 B31 推送订阅与通知偏好相关的 Nitro 路由处理器清单；特性关闭时返回空数组。
 * 将相对路径解析为 POSIX 风格绝对路径，兼容 Windows 环境下的 Nitro 路由注册。
 */
export function b31PushPrefsNitroHandlers(baseUrl: string | URL) {
  if (!b31DraftEnabled()) return [];
  const handler = (relativePath: string) => fileURLToPath(new URL(relativePath, baseUrl)).replace(/\\/g, '/');
  return [
    { route: '/api/v2/push/subscriptions', method: 'get' as const, handler: handler('./server/handlers/b31/push-subscriptions.get.ts') },
    { route: '/api/v2/push/subscriptions', method: 'post' as const, handler: handler('./server/handlers/b31/push-subscriptions.post.ts') },
    { route: '/api/v2/push/subscriptions/:id', method: 'delete' as const, handler: handler('./server/handlers/b31/push-subscription.delete.ts') },
    { route: '/api/v2/notifications/preferences', method: 'get' as const, handler: handler('./server/handlers/b31/notification-preferences.get.ts') },
    { route: '/api/v2/notifications/preferences', method: 'patch' as const, handler: handler('./server/handlers/b31/notification-preferences.patch.ts') }
  ];
}

/**
 * 生成 B31 社交扩展（帖子串、列表及成员、列表时间线）与账号导出相关的 Nitro 路由处理器清单；
 * 特性关闭时返回空数组。
 */
export function b31SocialNitroHandlers(baseUrl: string | URL) {
  if (!b31DraftEnabled()) return [];
  const handler = (relativePath: string) => fileURLToPath(new URL(relativePath, baseUrl)).replace(/\\/g, '/');
  return [
    { route: '/api/v2/posts/threads', method: 'post' as const, handler: handler('./server/handlers/b31/posts-threads.post.ts') },
    { route: '/api/v2/posts/:id/thread', method: 'get' as const, handler: handler('./server/handlers/b31/post-thread.get.ts') },
    { route: '/api/v2/lists', method: 'get' as const, handler: handler('./server/handlers/b31/lists.get.ts') },
    { route: '/api/v2/lists', method: 'post' as const, handler: handler('./server/handlers/b31/lists.post.ts') },
    { route: '/api/v2/lists/:id', method: 'get' as const, handler: handler('./server/handlers/b31/list.get.ts') },
    { route: '/api/v2/lists/:id', method: 'patch' as const, handler: handler('./server/handlers/b31/list.patch.ts') },
    { route: '/api/v2/lists/:id', method: 'delete' as const, handler: handler('./server/handlers/b31/list.delete.ts') },
    { route: '/api/v2/lists/:id/members/:userId', method: 'post' as const, handler: handler('./server/handlers/b31/list-member.post.ts') },
    { route: '/api/v2/lists/:id/members/:userId', method: 'delete' as const, handler: handler('./server/handlers/b31/list-member.delete.ts') },
    { route: '/api/v2/lists/:id/timeline', method: 'get' as const, handler: handler('./server/handlers/b31/list-timeline.get.ts') },
    { route: '/api/v2/account/exports', method: 'post' as const, handler: handler('./server/handlers/b31/account-exports.post.ts') },
    { route: '/api/v2/account/exports/:id', method: 'get' as const, handler: handler('./server/handlers/b31/account-export.get.ts') },
    { route: '/api/v2/account/exports/:id/download', method: 'get' as const, handler: handler('./server/handlers/b31/account-export-download.get.ts') }
  ];
}

/** 汇总所有 B31 模块的 Nitro 路由处理器列表供 Nuxt 配置一次性注入 */
export function b31NitroHandlers(baseUrl: string | URL) {
  return [...b31PushPrefsNitroHandlers(baseUrl), ...b31SocialNitroHandlers(baseUrl)];
}
