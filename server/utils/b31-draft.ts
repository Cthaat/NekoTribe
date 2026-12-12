import { fileURLToPath } from 'node:url';
import type { H3Event } from 'h3';
import { setResponseHeader } from 'h3';
import { b31NotFound } from '../services/b31/errors';

export function b31DraftEnabled(): boolean {
  return process.env.NUXT_B31_ENABLE !== '0';
}

export function b31HandlerGate(event: H3Event): void {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!b31DraftEnabled()) b31NotFound();
}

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

export function b31NitroHandlers(baseUrl: string | URL) {
  return [...b31PushPrefsNitroHandlers(baseUrl), ...b31SocialNitroHandlers(baseUrl)];
}
