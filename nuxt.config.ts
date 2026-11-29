// https://nuxt.com/docs/api/configuration/nuxt-config
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import tailwindcss from '@tailwindcss/vite';
import publicTermsCatalog from './specifications/requirements/ai-public-terms-catalog.json';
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
  app: {
    pageTransition: { name: 'page', mode: 'out-in' }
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
    function debugPages(_options, nuxt) {
      if (nuxt.options.dev && process.env.NUXT_ENABLE_DEBUG_PAGES === '1') return;
      const debugFiles = new Set(['test.vue', 'test-token-refresh.vue', 'ws/index.vue']);
      nuxt.hook('pages:extend', pages => {
        for (let index = pages.length - 1; index >= 0; index--) {
          const name = pages[index]?.file?.replaceAll('\\', '/').split('/app/pages/').at(-1);
          if (name && debugFiles.has(name)) pages.splice(index, 1);
        }
      });
    },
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

  css: ['~/assets/css/tailwind.css'],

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
    // Typed API responses reference these legacy server declarations.
    tsConfig: {
      compilerOptions: { allowImportingTsExtensions: true },
      files: [
        '../server/type.d.ts',
        '../server/api/v1/analytics/type.d.ts',
        '../server/api/v1/auth/type.d.ts',
        '../server/api/v1/follow/type.d.ts',
        '../server/api/v1/hashtags/type.d.ts',
        '../server/api/v1/interactions/type.d.ts',
        '../server/api/v1/notifications/type.d.ts',
        '../server/api/v1/tweets/type.d.ts',
        '../server/api/v1/users/type.d.ts'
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
    handlers: [
      ...(bookmarkCollectionsDraft ? [
        { route:'/api/v2/users/me/bookmark-collections',method:'get',handler:fileURLToPath(new URL('./server/handlers/bookmark-collections/list.get.ts',import.meta.url)) },
        { route:'/api/v2/users/me/bookmark-collections',method:'post',handler:fileURLToPath(new URL('./server/handlers/bookmark-collections/create.post.ts',import.meta.url)) },
        { route:'/api/v2/users/me/bookmark-collections/:id',method:'patch',handler:fileURLToPath(new URL('./server/handlers/bookmark-collections/update.patch.ts',import.meta.url)) },
        { route:'/api/v2/users/me/bookmark-collections/:id',method:'delete',handler:fileURLToPath(new URL('./server/handlers/bookmark-collections/delete.delete.ts',import.meta.url)) },
        { route:'/api/v2/posts/:id/bookmark-collections/:collection_id',method:'put',handler:fileURLToPath(new URL('./server/handlers/bookmark-collections/item.put.ts',import.meta.url)) },
        { route:'/api/v2/posts/:id/bookmark-collections/:collection_id',method:'delete',handler:fileURLToPath(new URL('./server/handlers/bookmark-collections/item.delete.ts',import.meta.url)) },
      ] as const : []),
      ...(postRevisionsDraft ? [
        { route: '/api/v2/posts/:id/revisions', method: 'get', handler: fileURLToPath(new URL('./server/handlers/post-revisions/list.get.ts', import.meta.url)) }
      ] as const : [])
    ],
    replace: {
      'process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED': JSON.stringify(bookmarkCollectionsDraft ? '1' : '0'),
      'process.env.NEKO_POST_REVISIONS_COMPILED': JSON.stringify(postRevisionsDraft ? '1' : '0')
    },
    debug: false,
    typescript: {
      tsConfig: { compilerOptions: { allowImportingTsExtensions: true } }
    },
    experimental: {
      websocket: true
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
      wsUrl: '',
      apiBase: '',
      storageBase: ''
    }
  }
});
