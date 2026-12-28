// https://nuxt.com/docs/api/configuration/nuxt-config
import { fileURLToPath } from 'node:url';
const posixPath = (relativePath: string) =>
  fileURLToPath(new URL(relativePath, import.meta.url)).replace(/\\/g, '/');
import { searchDraftRoutes } from './config/search-draft';
import { clientRuntimeChunk, normalizeCssSourcemap } from './config/vite-build';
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
    rootAttrs: { class: 'isolate' },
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
    '~/server': posixPath('./server'),
    '@/server': posixPath('./server')
  },

  modules: [
    '@nuxt/eslint',
    '@nuxt/fonts',
    '@nuxt/icon',
    '@nuxt/image',
    'shadcn-nuxt',
    '@nuxtjs/color-mode',
    '@nuxtjs/i18n',
    '@pinia/nuxt'
  ],

  css: ['~/assets/css/tailwind.css', '~/assets/css/content-motion.css'],

  hooks: {
    'vite:extendConfig': normalizeCssSourcemap
  },
  vite: {
    plugins: [tailwindcss(), clientRuntimeChunk()],
    // Nuxt imports unctx both by package name and by its resolved transform-helper path.
    ssr: { noExternal: ['unctx'] },
    ...(viteServerConfig ? { server: viteServerConfig } : {})
  },

  colorMode: {
    classSuffix: '',
    disableTransition: true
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
      tasks: { 'media:reconcile-expired': { handler: posixPath('./server/handlers/media-maintenance.ts') } }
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
            handler: posixPath('./server/handlers/global-search/' + entry + '.ts')
          }))
        : []),
      ...(unreadDraft
        ? [{ route: '/api/v2/sync/unread-summary', method: 'get' as const,
            handler: posixPath('./server/handlers/unread-summary.get.ts') }]
        : []),
      ...(mediaDraft
        ? [
            { route: '/api/v2/media/uploads/init', method: 'post' as const,
              handler: posixPath('./server/handlers/media-init.post.ts') },
            { route: '/api/v2/media/uploads/:upload_id/complete', method: 'post' as const,
              handler: posixPath('./server/handlers/media-complete.post.ts') }
          ]
        : []),
      ...(bookmarkCollectionsDraft
        ? [
            { route: '/api/v2/users/me/bookmark-collections', method: 'get' as const,
              handler: posixPath('./server/handlers/bookmark-collections/list.get.ts') },
            { route: '/api/v2/users/me/bookmark-collections', method: 'post' as const,
              handler: posixPath('./server/handlers/bookmark-collections/create.post.ts') },
            { route: '/api/v2/users/me/bookmark-collections/:id', method: 'patch' as const,
              handler: posixPath('./server/handlers/bookmark-collections/update.patch.ts') },
            { route: '/api/v2/users/me/bookmark-collections/:id', method: 'delete' as const,
              handler: posixPath('./server/handlers/bookmark-collections/delete.delete.ts') },
            { route: '/api/v2/posts/:id/bookmark-collections/:collection_id', method: 'put' as const,
              handler: posixPath('./server/handlers/bookmark-collections/item.put.ts') },
            { route: '/api/v2/posts/:id/bookmark-collections/:collection_id', method: 'delete' as const,
              handler: posixPath('./server/handlers/bookmark-collections/item.delete.ts') }
          ]
        : []),
      ...(postRevisionsDraft
        ? [
            { route: '/api/v2/posts/:id/revisions', method: 'get' as const,
              handler: posixPath('./server/handlers/post-revisions/list.get.ts') }
          ]
        : []),
      ...(chatThreadsDraft
        ? [
            { route: '/api/v2/chat/channels/:channel_id/messages/:message_id/thread', method: 'get' as const,
              handler: posixPath('./server/handlers/chat-threads/thread.get.ts') }
          ]
        : []),
      ...(chatSearchDraft
        ? [
            { route: '/api/v2/chat/messages/search', method: 'get' as const,
              handler: posixPath('./server/handlers/chat-search/search.get.ts') }
          ]
        : []),
      ...(callHistoryDraft
        ? [
            { route: '/api/v2/calls/history', method: 'get' as const,
              handler: posixPath('./server/handlers/call-history/history.get.ts') }
          ]
        : []),
      ...(translationDraftEnabled()
        ? [{ route: translationDraftPath, method: 'post' as const,
            handler: posixPath('./server/handlers/ai-translation/translate.post.ts') }]
        : []),
      ...(postSummaryDraftEnabled()
        ? [{ route: '/api/v2/ai/posts/:id/summarize', method: 'post' as const,
            handler: posixPath('./server/handlers/ai-post-summary/summarize.post.ts') }]
        : []),
      ...(channelDigestDraftEnabled()
        ? [{ route: '/api/v2/ai/chat/channels/:id/digest', method: 'post' as const,
            handler: posixPath('./server/handlers/ai-channel-digest/digest.post.ts') }]
        : []),
      ...(groupDocsDraftEnabled()
        ? [
            { route: '/api/v2/groups/:id/knowledge-docs', method: 'get' as const,
              handler: posixPath('./server/handlers/group-knowledge-docs/collection.get.ts') },
            { route: '/api/v2/groups/:id/knowledge-docs', method: 'post' as const,
              handler: posixPath('./server/handlers/group-knowledge-docs/collection.post.ts') },
            { route: '/api/v2/groups/:id/knowledge-docs/:doc_id', method: 'get' as const,
              handler: posixPath('./server/handlers/group-knowledge-docs/document.get.ts') },
            { route: '/api/v2/groups/:id/knowledge-docs/:doc_id', method: 'patch' as const,
              handler: posixPath('./server/handlers/group-knowledge-docs/document.patch.ts') },
            { route: '/api/v2/groups/:id/knowledge-docs/:doc_id', method: 'delete' as const,
              handler: posixPath('./server/handlers/group-knowledge-docs/document.delete.ts') }
          ]
        : [])
    ])),
    ...((plugins => (plugins.length ? { plugins } : {}))([
      ...(searchDraft
        ? [posixPath('./server/handlers/global-search/startup.ts')]
        : []),
      ...(unreadDraft
        ? [posixPath('./server/handlers/unread-delivery.ts')]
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
      siteUrl: '',
      storageBase: '',
      b13MediaMultipartEnabled: true,
      b21BookmarksRevisionsEnabled: true,
      b22ChatDiscoveryEnabled: true,
      b23AiReadingEnabled: true,
      b23KnowledgeDocumentsEnabled: 'auto',
      b31ClientEnabled: true,
      browserPushCheck: process.env.NUXT_PUBLIC_BROWSER_PUSH_CHECK || '0',
      vapidPublicKey: process.env.NUXT_PUBLIC_VAPID_PUBLIC_KEY || ''
    }
  }
});
