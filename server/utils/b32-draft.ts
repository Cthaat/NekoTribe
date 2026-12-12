import { fileURLToPath } from 'node:url';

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
