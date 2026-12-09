import { fileURLToPath } from 'node:url';
import type { H3Event } from 'h3';
import { setResponseHeader } from 'h3';
import { b31NotFound } from '../services/b31/errors';

export function b31DraftEnabled(): boolean {
  return process.env.NUXT_B31_ENABLE === '1';
}

export function b31HandlerGate(event: H3Event): void {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!b31DraftEnabled()) b31NotFound();
}

export function b31PushPrefsNitroHandlers(baseUrl: string | URL) {
  if (!b31DraftEnabled()) return [];
  const handler = (relativePath: string) =>
    fileURLToPath(new URL(relativePath, baseUrl));
  return [
    {
      route: '/api/v2/push/subscriptions',
      method: 'get' as const,
      handler: handler('./server/handlers/b31/push-subscriptions.get.ts')
    },
    {
      route: '/api/v2/push/subscriptions',
      method: 'post' as const,
      handler: handler('./server/handlers/b31/push-subscriptions.post.ts')
    },
    {
      route: '/api/v2/push/subscriptions/:id',
      method: 'delete' as const,
      handler: handler('./server/handlers/b31/push-subscription.delete.ts')
    },
    {
      route: '/api/v2/notifications/preferences',
      method: 'get' as const,
      handler: handler('./server/handlers/b31/notification-preferences.get.ts')
    },
    {
      route: '/api/v2/notifications/preferences',
      method: 'patch' as const,
      handler: handler('./server/handlers/b31/notification-preferences.patch.ts')
    }
  ];
}
