// https://nuxt.com/docs/api/configuration/nuxt-config
// Nuxt 4 前端与 Nitro 服务端核心配置文件。
// 职责：统一管理前端模块、Tailwind/Vite HMR、i18n、构建期草稿特性开关（动态路由/插件/编译宏替换）以及可移植的 runtimeConfig 默认模板。
import { fileURLToPath } from 'node:url';

// 将相对当前配置文件的路径转换为 POSIX 斜杠绝对路径，避免 Windows 反斜杠在 Nitro/Vite 路径解析中引发差异。
const posixPath = (relativePath: string) =>
  fileURLToPath(new URL(relativePath, import.meta.url)).replace(/\\/g, '/');
import { searchDraftRoutes } from './config/search-draft';
import tailwindcss from '@tailwindcss/vite';
import publicTermsCatalog from './specifications/requirements/ai-public-terms-catalog.json';
import { b31NitroHandlers } from './server/utils/b31-draft';
import { b32OgNitroHandlers } from './server/utils/b32-draft';
import { channelDigestDraftEnabled, groupDocsDraftEnabled, postSummaryDraftEnabled, translationDraftEnabled, translationDraftPath } from './server/utils/translation-draft';
import { parseTermsCatalog } from './server/services/ai/public-terms-source';

// 构建期草稿功能开关：默认全部开启，仅当对应环境变量显式设为 '0' 时在构建产物中剔除。
const searchDraft = process.env.NEKO_NUXT_SEARCH_DRAFT !== '0';
const unreadDraft = process.env.NEKO_NUXT_UNREAD_DRAFT !== '0';
const mediaDraft = process.env.NEKO_NUXT_MEDIA_DRAFT !== '0';
const bookmarkCollectionsDraft = process.env.NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT !== '0';
const postRevisionsDraft = process.env.NEKO_NUXT_POST_REVISIONS_DRAFT !== '0';
const chatThreadsDraft = process.env.NEKO_NUXT_CHAT_THREADS_DRAFT !== '0';
const chatSearchDraft = process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT !== '0';
const chatThreadsWriteDraft = process.env.NEKO_NUXT_CHAT_THREADS_WRITE_DRAFT !== '0';
// 写入线程依赖读取线程的路由与数据结构，禁止单独开启写开关而关闭读开关。
if (chatThreadsWriteDraft && !chatThreadsDraft) {
  throw new Error('The isolated Nuxt thread writer requires the thread reader');
}
const callHistoryDraft = process.env.NEKO_NUXT_CALL_HISTORY_DRAFT !== '0';
const callPersistenceDraft = process.env.NEKO_NUXT_CALL_PERSISTENCE_DRAFT !== '0';
// 通话持久化依赖通话历史功能，防止出现只写无读或表结构不一致的构建组合。
if (callPersistenceDraft && !callHistoryDraft) {
  throw new Error('The isolated Nuxt call persistence candidate requires call history');
}

// 开发期 Vite HMR 连接协议类型，仅允许标准 WebSocket 协议。
type ViteHmrProtocol = 'ws' | 'wss';

// 供反向代理或容器环境覆写的 Vite HMR 客户端连接参数。
interface ViteHmrConfig {
  protocol?: ViteHmrProtocol;
  host?: string;
  clientPort?: number;
}

// Vite dev server 子配置对象，仅封装按需注入的 hmr 字段。
interface ViteServerConfig {
  hmr: ViteHmrConfig;
}

// 解析 NUXT_DEV_HMR_PROTOCOL，非法值直接忽略以回退到 Vite 默认推导。
function devHmrProtocol(): ViteHmrProtocol | undefined {
  const protocol = process.env.NUXT_DEV_HMR_PROTOCOL;
  if (protocol === 'ws' || protocol === 'wss') {
    return protocol;
  }
  return undefined;
}

// 解析 NUXT_DEV_HMR_CLIENT_PORT，仅接受正整数端口号。
function devHmrClientPort(): number | undefined {
  const rawPort = process.env.NUXT_DEV_HMR_CLIENT_PORT;
  if (!rawPort) return undefined;

  const port = Number.parseInt(rawPort, 10);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

// 聚合开发期 Vite HMR 覆写配置；若未提供任何环境变量则返回 undefined，避免覆盖默认行为。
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
  // 低内存或 CI 场景可通过 NUXT_DISABLE_SOURCEMAP=1 关闭前后端 sourcemap 以缩短构建时间。
  ...(process.env.NUXT_DISABLE_SOURCEMAP === '1' && {
    sourcemap: { client: false, server: false }
  }),
  // 将规格目录中的公开 AI 术语参考解析后冻结副本注入 appConfig，供前后端共享展示。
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

  // 显式映射服务端目录别名，确保服务端模块与共享代码统一通过 ~/server 或 @/server 引用。
  alias: {
    '~/server': posixPath('./server'),
    '@/server': posixPath('./server')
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

  // 国际化路由采用显式语言前缀策略（/zh/...、/en/...），首次无前缀访问按浏览器与 Cookie 偏好重定向。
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

  // Nitro 服务端引擎配置：动态注册草稿路由处理器、编译期特性宏、后台维护任务及 WebSocket 支持。
  nitro: {
    // 媒体分片草稿启用时注册过期上传会话对账与清理任务。
    ...(mediaDraft && {
      tasks: { 'media:reconcile-expired': { handler: posixPath('./server/handlers/media-maintenance.ts') } }
    }),
    // 在构建期将草稿开关固化为静态字符串常量，供中间件和模型层进行零开销分支判断与死代码裁剪。
    replace: {
      'process.env.NEKO_UNREAD_DRAFT_COMPILED': JSON.stringify(unreadDraft ? '1' : '0'),
      'process.env.NEKO_MEDIA_DRAFT_COMPILED': JSON.stringify(mediaDraft ? '1' : '0'),
      'process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED': JSON.stringify(bookmarkCollectionsDraft ? '1' : '0'),
      'process.env.NEKO_POST_REVISIONS_COMPILED': JSON.stringify(postRevisionsDraft ? '1' : '0')
    },
    // 按各特性开关收集动态 Nitro 路由处理器，仅在列表非空时写入 handlers 字段。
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
    // 按搜索与未读草稿开关注册对应的 Nitro 启动/投递插件。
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
      storageBase: '',
      b13MediaMultipartEnabled: true,
      b21BookmarksRevisionsEnabled: true,
      b22ChatDiscoveryEnabled: true,
      b23AiReadingEnabled: true,
      b31ClientEnabled: true
    }
  }
});
