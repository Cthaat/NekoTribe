// https://nuxt.com/docs/api/configuration/nuxt-config
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { searchDraftRoutes } from './config/search-draft';
import tailwindcss from '@tailwindcss/vite';
import publicTermsCatalog from './specifications/requirements/ai-public-terms-catalog.json';
import { b31NitroHandlers } from './server/utils/b31-draft';
import { b32OgNitroHandlers } from './server/utils/b32-draft';
import { channelDigestDraftEnabled, groupDocsDraftEnabled, postSummaryDraftEnabled, translationDraftEnabled, translationDraftPath } from './server/utils/translation-draft';
import { parseTermsCatalog } from './server/services/ai/public-terms-source';

const bookmarkCollectionsDraft = process.env.NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT === '1';
const postRevisionsDraft = process.env.NEKO_NUXT_POST_REVISIONS_DRAFT === '1';
if (bookmarkCollectionsDraft || postRevisionsDraft) {
  // A combined candidate uses #185, whose catalog includes #184's T28.
  for (const [name,sha] of Object.entries({
    'schema-definition.mjs': postRevisionsDraft
      ? 'd5c0a808e253bb88fc7ed501e7b4ef617ed6bbc06d0c668cab53203dfa303ca6'
      : '883d80ef93bf3bf738ea37f8894e709fd29bcf9cf2f68ccaab8b05294f2a23fc',
    'schema.mjs':'9335ded9fb0293c43e44976d36be79b266851e7082f64939666f95e480c7bd3a',
  })) {
    const source = readFileSync(new URL('./server/database/'+name,import.meta.url),'utf8');
    if (createHash('sha256').update(source.replace(/\r\n/g,'\n')).digest('hex') !== sha) {
      throw new Error('The isolated B2.1 build requires its frozen authority schema modules');
    }
  }
}

// The opt-in integration build uses the two runtime sources listed in the
// frozen R3 catalog. A migrated Oracle alone cannot register a Nuxt feature.
if (process.env.NEKO_NUXT_MEDIA_DRAFT === '1') {
  for (const [source,digest] of Object.entries({
    'schema-definition.mjs':'bb9b692653c284e9d2a22e7765d5e39419cb6ccde54e2695bda5fb76c7cdc68a',
    'schema.mjs':'5d5339e77aabf1f90de8b7e7a11c5752496665ba38ba0a6bf9ff121faf119161'
  })) {
    const text = readFileSync(new URL('./server/database/'+source,import.meta.url),'utf8');
    if (createHash('sha256').update(text.replace(/\r\n/g,'\n')).digest('hex') !== digest) {
      throw new Error('Isolated media build requires the #169 R3 server/database/'+source);
    }
  }
}

const chatThreadsDraft = process.env.NEKO_NUXT_CHAT_THREADS_DRAFT === '1';
const chatSearchDraft = process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT === '1';
const chatThreadsWriteDraft = process.env.NEKO_NUXT_CHAT_THREADS_WRITE_DRAFT === '1';
if (chatThreadsWriteDraft && !chatThreadsDraft) {
  throw new Error('The isolated Nuxt thread writer requires the thread reader');
}
const callHistoryDraft = process.env.NEKO_NUXT_CALL_HISTORY_DRAFT === '1';
const callPersistenceDraft = process.env.NEKO_NUXT_CALL_PERSISTENCE_DRAFT === '1';
if (callPersistenceDraft && !callHistoryDraft) {
  throw new Error('The isolated Nuxt call persistence candidate requires call history');
}
if (chatThreadsDraft || chatSearchDraft || callHistoryDraft) {
  const source = readFileSync(new URL('./server/database/schema-definition.mjs', import.meta.url));
  const blob = createHash('sha1').update(`blob ${source.length}\0`).update(source).digest('hex');
  // Authority #199 R2 at 031670d7767e9ddc6da9aea30b29c2b43ac3dde4.
  if (blob !== '8077d7f3296746f2cf324550765bd119bac3ba59') {
    throw new Error('The isolated Nuxt chat discovery candidate requires its frozen authority schema definition');
  }
}

type ViteHmrProtocol = 'ws' | 'wss';

interface ViteHmrConfig {
  protocol?: ViteHmrProtocol;
  host?: string;
  clientPort?: number;
}

interface ViteServerConfig {
  hmr: ViteHmrConfig;
}

function devHmrProtocol(): ViteHmrProtocol | undefined {
  const protocol = process.env.NUXT_DEV_HMR_PROTOCOL;
  if (protocol === 'ws' || protocol === 'wss') {
    return protocol;
  }
  return undefined;
}

function devHmrClientPort(): number | undefined {
  const rawPort = process.env.NUXT_DEV_HMR_CLIENT_PORT;
  if (!rawPort) return undefined;

  const port = Number.parseInt(rawPort, 10);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

function devViteServerConfig(): ViteServerConfig | undefined {
  const hmr: ViteHmrConfig = {
    protocol: devHmrProtocol(),
    host: process.env.NUXT_DEV_HMR_HOST || undefined,
    clientPort: devHmrClientPort()
  };

  if (!hmr.protocol && !hmr.host && !hmr.clientPort) {
    return undefined;
  }

  return { hmr };
}

const viteServerConfig = devViteServerConfig();

export default defineNuxtConfig({
  ...(process.env.NUXT_DISABLE_SOURCEMAP === '1' && {
    sourcemap: { client: false, server: false }
  }),
  appConfig: {
    publicTermsReferences: parseTermsCatalog(publicTermsCatalog).slice()
  },
  compatibilityDate: '2026-04-26',
  experimental: { viewTransition: true },
  app: {
    pageTransition: { name: 'page' },
    layoutTransition: { name: 'page' }
  },
  debug: false,
  devtools: {
    enabled:
      process.env.NODE_ENV !== 'production' &&
      process.env.NUXT_DEVTOOLS !== 'false'
  },

  alias: {
    '~/server': fileURLToPath(
      new URL('./server', import.meta.url)
    ),
    '@/server': fileURLToPath(
      new URL('./server', import.meta.url)
    )
  },

  modules: [
    '@nuxt/eslint',
    '@nuxt/fonts',
    '@nuxt/icon',
    '@nuxt/image',
    '@nuxt/ui',
    'shadcn-nuxt',
    '@nuxtjs/color-mode',
    '@nuxtjs/i18n',
    '@pinia/nuxt'
  ],

  css: ['~/assets/css/tailwind.css', '~/assets/css/content-motion.css'],

  vite: {
    plugins: [tailwindcss()],
    ...(viteServerConfig ? { server: viteServerConfig } : {})
  },

  colorMode: {
    classSuffix: ''
  },

  shadcn: {
    /**
     * Prefix for all the imported component
     */
    prefix: '',
    /**
     * Directory that the component lives in.
     * @default "./components/ui"
     */
    componentDir: './app/components/ui'
  },

  typescript: {
    strict: true,
    // Typed API responses reference shared declarations.
    tsConfig: {
      compilerOptions: { allowImportingTsExtensions: true },
      files: [
        '../server/type.d.ts'
      ]
    }
  },

  i18n: {
    strategy: 'prefix',
    locales: [
      {
        code: 'en',
        name: 'English',
        language: 'en-US',
        file: 'en.json'
      },
      {
        code: 'zh',
        name: '简体中文',
        language: 'zh-CN',
        file: 'zh.json'
      }
    ],
    defaultLocale: 'zh',
    lazy: true,
    langDir: 'locales',
    detectBrowserLanguage: {
      useCookie: true,
      cookieKey: 'nekotribe_locale',
      redirectOn: 'root',
      fallbackLocale: 'zh'
    }
  },

  nitro: {
    ...(process.env.NEKO_NUXT_MEDIA_DRAFT === '1' && {
      tasks: { 'media:reconcile-expired': { handler: fileURLToPath(new URL('./server/handlers/media-maintenance.ts', import.meta.url)) } }
    }),
    replace: {
      'process.env.NEKO_UNREAD_DRAFT_COMPILED': JSON.stringify(process.env.NEKO_NUXT_UNREAD_DRAFT === '1' ? '1' : '0'),
      'process.env.NEKO_MEDIA_DRAFT_COMPILED': JSON.stringify(process.env.NEKO_NUXT_MEDIA_DRAFT === '1' ? '1' : '0'),
      'process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED': JSON.stringify(bookmarkCollectionsDraft ? '1' : '0'),
      'process.env.NEKO_POST_REVISIONS_COMPILED': JSON.stringify(postRevisionsDraft ? '1' : '0')
    },
    ...((handlers => (handlers.length ? { handlers } : {}))([
      ...b31NitroHandlers(import.meta.url),
      ...b32OgNitroHandlers(import.meta.url),
      ...(process.env.NEKO_NUXT_SEARCH_DRAFT === '1'
        ? searchDraftRoutes.map(({ route, method, entry }) => ({
            route,
            method,
            handler: fileURLToPath(new URL('./server/handlers/global-search/' + entry + '.ts', import.meta.url))
          }))
        : []),
      ...(process.env.NEKO_NUXT_UNREAD_DRAFT === '1'
        ? [{ route: '/api/v2/sync/unread-summary', method: 'get' as const,
            handler: fileURLToPath(new URL('./server/handlers/unread-summary.get.ts', import.meta.url)) }]
        : []),
      ...(process.env.NEKO_NUXT_MEDIA_DRAFT === '1'
        ? [
            { route: '/api/v2/media/uploads/init', method: 'post' as const,
              handler: fileURLToPath(new URL('./server/handlers/media-init.post.ts', import.meta.url)) },
            { route: '/api/v2/media/uploads/:upload_id/complete', method: 'post' as const,
              handler: fileURLToPath(new URL('./server/handlers/media-complete.post.ts', import.meta.url)) }
          ]
        : []),
      ...(bookmarkCollectionsDraft
        ? [
            { route: '/api/v2/users/me/bookmark-collections', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/bookmark-collections/list.get.ts', import.meta.url)) },
            { route: '/api/v2/users/me/bookmark-collections', method: 'post' as const,
              handler: fileURLToPath(new URL('./server/handlers/bookmark-collections/create.post.ts', import.meta.url)) },
            { route: '/api/v2/users/me/bookmark-collections/:id', method: 'patch' as const,
              handler: fileURLToPath(new URL('./server/handlers/bookmark-collections/update.patch.ts', import.meta.url)) },
            { route: '/api/v2/users/me/bookmark-collections/:id', method: 'delete' as const,
              handler: fileURLToPath(new URL('./server/handlers/bookmark-collections/delete.delete.ts', import.meta.url)) },
            { route: '/api/v2/posts/:id/bookmark-collections/:collection_id', method: 'put' as const,
              handler: fileURLToPath(new URL('./server/handlers/bookmark-collections/item.put.ts', import.meta.url)) },
            { route: '/api/v2/posts/:id/bookmark-collections/:collection_id', method: 'delete' as const,
              handler: fileURLToPath(new URL('./server/handlers/bookmark-collections/item.delete.ts', import.meta.url)) }
          ]
        : []),
      ...(postRevisionsDraft
        ? [
            { route: '/api/v2/posts/:id/revisions', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/post-revisions/list.get.ts', import.meta.url)) }
          ]
        : []),
      ...(chatThreadsDraft
        ? [
            { route: '/api/v2/chat/channels/:channel_id/messages/:message_id/thread', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/chat-threads/thread.get.ts', import.meta.url)) }
          ]
        : []),
      ...(chatSearchDraft
        ? [
            { route: '/api/v2/chat/messages/search', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/chat-search/search.get.ts', import.meta.url)) }
          ]
        : []),
      ...(callHistoryDraft
        ? [
            { route: '/api/v2/calls/history', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/call-history/history.get.ts', import.meta.url)) }
          ]
        : []),
      ...(translationDraftEnabled()
        ? [{ route: translationDraftPath, method: 'post' as const,
            handler: fileURLToPath(new URL('./server/handlers/ai-translation/translate.post.ts', import.meta.url)) }]
        : []),
      ...(postSummaryDraftEnabled()
        ? [{ route: '/api/v2/ai/posts/:id/summarize', method: 'post' as const,
            handler: fileURLToPath(new URL('./server/handlers/ai-post-summary/summarize.post.ts', import.meta.url)) }]
        : []),
      ...(channelDigestDraftEnabled()
        ? [{ route: '/api/v2/ai/chat/channels/:id/digest', method: 'post' as const,
            handler: fileURLToPath(new URL('./server/handlers/ai-channel-digest/digest.post.ts', import.meta.url)) }]
        : []),
      ...(groupDocsDraftEnabled()
        ? [
            { route: '/api/v2/groups/:id/knowledge-docs', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/group-knowledge-docs/collection.get.ts', import.meta.url)) },
            { route: '/api/v2/groups/:id/knowledge-docs', method: 'post' as const,
              handler: fileURLToPath(new URL('./server/handlers/group-knowledge-docs/collection.post.ts', import.meta.url)) },
            { route: '/api/v2/groups/:id/knowledge-docs/:doc_id', method: 'get' as const,
              handler: fileURLToPath(new URL('./server/handlers/group-knowledge-docs/document.get.ts', import.meta.url)) },
            { route: '/api/v2/groups/:id/knowledge-docs/:doc_id', method: 'patch' as const,
              handler: fileURLToPath(new URL('./server/handlers/group-knowledge-docs/document.patch.ts', import.meta.url)) },
            { route: '/api/v2/groups/:id/knowledge-docs/:doc_id', method: 'delete' as const,
              handler: fileURLToPath(new URL('./server/handlers/group-knowledge-docs/document.delete.ts', import.meta.url)) }
          ]
        : [])
    ])),
    ...((plugins => (plugins.length ? { plugins } : {}))([
      ...(process.env.NEKO_NUXT_SEARCH_DRAFT === '1'
        ? [fileURLToPath(new URL('./server/handlers/global-search/startup.ts', import.meta.url))]
        : []),
      ...(process.env.NEKO_NUXT_UNREAD_DRAFT === '1'
        ? [fileURLToPath(new URL('./server/handlers/unread-delivery.ts', import.meta.url))]
        : [])
    ])),
    debug: false,
    typescript: {
      tsConfig: { compilerOptions: { allowImportingTsExtensions: true } }
    },
    experimental: {
      websocket: true,
      ...(process.env.NEKO_NUXT_MEDIA_DRAFT === '1' && {tasks:true})
    },
    prerender: {
      // 彻底禁用预渲染功能
      crawlLinks: false,
      routes: []
    }
  },

  // Defaults are portable; private deployment values are injected at runtime.
  // scripts/run-nuxt.mjs maps legacy .env keys to the matching NUXT_* keys.
  runtimeConfig: {
    apiServerBase: '',
    accessSecret: '',
    accessExpiresIn: '900',
    cookieSecure: false,
    refreshSecret: '',
    refreshExpiresIn: '2592000',
    nodeEnv: '',
    oracleHost: '',
    oraclePort: '',
    oracleSid: '',
    oracleServiceName: '',
    oracleUser: '',
    oraclePassword: '',
    oraclePoolMin: '2',
    oraclePoolMax: '10',
    oraclePoolIncrement: '1',
    redisUrl: '',
    redisHost: '',
    redisPort: '',
    redisDb: '',
    redisPassword: '',
    smtpHost: '',
    smtpPort: '',
    smtpUser: '',
    smtpPass: '',
    nlsLang: '',
    public: {
      globalSearchEnabled: false,
      unreadSummaryEnabled: false,
      wsUrl: '',
      apiBase: '',
      storageBase: '',
      b13MediaMultipartEnabled: false,
      b21BookmarksRevisionsEnabled: false,
      b22ChatDiscoveryEnabled: false,
      b23AiReadingEnabled: false,
      b31ClientEnabled: false
    }
  }
});
