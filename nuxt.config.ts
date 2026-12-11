// https://nuxt.com/docs/api/configuration/nuxt-config
import { fileURLToPath } from 'node:url';
import { searchDraftRoutes } from './config/search-draft';
import tailwindcss from '@tailwindcss/vite';
import publicTermsCatalog from './specifications/requirements/ai-public-terms-catalog.json';
import { b31NitroHandlers } from './server/utils/b31-draft';
import { b32OgNitroHandlers } from './server/utils/b32-draft';
import { channelDigestDraftEnabled, groupDocsDraftEnabled, postSummaryDraftEnabled, translationDraftEnabled, translationDraftPath } from './server/utils/translation-draft';
import { parseTermsCatalog } from './server/services/ai/public-terms-source';

const searchDraft = process.env.NEKO_NUXT_SEARCH_DRAFT !== '0';
const unreadDraft = process.env.NEKO_NUXT_UNREAD_DRAFT !== '0';
const mediaDraft = process.env.NEKO_NUXT_MEDIA_DRAFT !== '0';
const bookmarkCollectionsDraft = process.env.NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT !== '0';
const postRevisionsDraft = process.env.NEKO_NUXT_POST_REVISIONS_DRAFT !== '0';
const chatThreadsDraft = process.env.NEKO_NUXT_CHAT_THREADS_DRAFT !== '0';
const chatSearchDraft = process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT !== '0';
const chatThreadsWriteDraft = process.env.NEKO_NUXT_CHAT_THREADS_WRITE_DRAFT !== '0';
if (chatThreadsWriteDraft && !chatThreadsDraft) {
  throw new Error('The isolated Nuxt thread writer requires the thread reader');
}
const callHistoryDraft = process.env.NEKO_NUXT_CALL_HISTORY_DRAFT !== '0';
const callPersistenceDraft = process.env.NEKO_NUXT_CALL_PERSISTENCE_DRAFT !== '0';
if (callPersistenceDraft && !callHistoryDraft) {
  throw new Error('The isolated Nuxt call persistence candidate requires call history');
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
    // Nuxt imports unctx both by package name and by its resolved transform-helper path.
    ssr: { noExternal: ['unctx'] },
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
    langDir: 'locales',
    detectBrowserLanguage: {
      useCookie: true,
      cookieKey: 'nekotribe_locale',
      redirectOn: 'no prefix',
      fallbackLocale: 'zh'
    }
  },

  nitro: {
    ...(mediaDraft && {
      tasks: { 'media:reconcile-expired': { handler: fileURLToPath(new URL('./server/handlers/media-maintenance.ts', import.meta.url)) } }
    }),
    replace: {
      'process.env.NEKO_UNREAD_DRAFT_COMPILED': JSON.stringify(unreadDraft ? '1' : '0'),
      'process.env.NEKO_MEDIA_DRAFT_COMPILED': JSON.stringify(mediaDraft ? '1' : '0'),
      'process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED': JSON.stringify(bookmarkCollectionsDraft ? '1' : '0'),
      'process.env.NEKO_POST_REVISIONS_COMPILED': JSON.stringify(postRevisionsDraft ? '1' : '0')
    },
    ...((handlers => (handlers.length ? { handlers } : {}))([
      ...b31NitroHandlers(import.meta.url),
      ...b32OgNitroHandlers(import.meta.url),
      ...(searchDraft
        ? searchDraftRoutes.map(({ route, method, entry }) => ({
            route,
            method,
            handler: fileURLToPath(new URL('./server/handlers/global-search/' + entry + '.ts', import.meta.url))
          }))
        : []),
      ...(unreadDraft
        ? [{ route: '/api/v2/sync/unread-summary', method: 'get' as const,
            handler: fileURLToPath(new URL('./server/handlers/unread-summary.get.ts', import.meta.url)) }]
        : []),
      ...(mediaDraft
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
      ...(searchDraft
        ? [fileURLToPath(new URL('./server/handlers/global-search/startup.ts', import.meta.url))]
        : []),
      ...(unreadDraft
        ? [fileURLToPath(new URL('./server/handlers/unread-delivery.ts', import.meta.url))]
        : [])
    ])),
    debug: false,
    typescript: {
      tsConfig: { compilerOptions: { allowImportingTsExtensions: true } }
    },
    experimental: {
      websocket: true,
      ...(mediaDraft && {tasks:true})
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
      globalSearchEnabled: true,
      unreadSummaryEnabled: true,
      wsUrl: '',
      apiBase: '',
      storageBase: '',
      b13MediaMultipartEnabled: true,
      b21BookmarksRevisionsEnabled: true,
      b22ChatDiscoveryEnabled: true,
      b23AiReadingEnabled: true,
      b31ClientEnabled: true
    }
  }
});
