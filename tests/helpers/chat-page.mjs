import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileScript, parse } from '@vue/compiler-sfc';
import { build } from 'esbuild';
import { effectScope, proxyRefs, reactive, ref } from 'vue';

const root = new URL('../../', import.meta.url);

export async function compileComponent(path) {
  const source = readFileSync(new URL(path, root), 'utf8');
  const { descriptor } = parse(source, { filename: path });
  const { content } = compileScript(descriptor, { id: path });
  // Include the page's actual composables, stubbing only their external dependencies.
  const modules = [...content.matchAll(/from '(@\/composables\/useChat\w+)'/g)]
    .map(([, name]) => name).filter(name => name !== '@/composables/useChatTyping');
  const moduleUrl = name => new URL(name.replace('@/', 'app/') + '.ts', root);
  const sources = [content, ...modules.map(name => readFileSync(moduleUrl(name), 'utf8'))];
  const imports = [...sources.join('\n').matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)];
  const vue = import.meta.resolve('vue');
  const compiled = await build({
    stdin: { contents: content, loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    plugins: [{ name: 'channel-fixture', setup(builder) {
      builder.onResolve({ filter: /^@\/composables\/useChat/ }, ({ path }) =>
        modules.includes(path) ? { path: fileURLToPath(moduleUrl(path)) } : undefined);
      builder.onResolve({ filter: /^@\/utils\/chat-channel-read$/ }, () => ({
        path: fileURLToPath(new URL('app/utils/chat-channel-read.ts', root))
      }));
      builder.onResolve({ filter: /^@\/composables\/useMessageArrivals$/ }, () => ({
        path: fileURLToPath(new URL('app/composables/useMessageArrivals.ts', root))
      }));
      builder.onResolve({ filter: /^file:/ }, args => ({ path: args.path, external: true }));
      builder.onResolve({ filter: /^@\/composables\/useMediaGallery$/ }, () => ({
        path: fileURLToPath(new URL('app/composables/useMediaGallery.ts', root))
      }));
      builder.onResolve({ filter: /^@\/utils\/private-media$/ }, () => ({
        path: fileURLToPath(new URL('app/utils/private-media.ts', root))
      }));
      builder.onResolve({ filter: /.*/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => {
        const fixture = 'globalThis.__privateChatFixture';
        const stubs = {
          vue: `export * from ${JSON.stringify(vue)};
            export const onMounted = () => {};
            export const onBeforeUnmount = () => {};`,
          'vue-sonner': `export const toast = {
            error: message => ${fixture}.errors.push(message), success: () => {}
          };`,
          '@/stores/user': `export const usePreferenceStore = () => ${fixture}.store;`,
          '@/composables/useCommandChatSearch': `export const useCommandChatSearch = () => ${fixture}.commandSearch;`,
          '@/services/auth-request-queue': `export const authQueueFor = () => ({ revision: 0, isIdentityChanging: false });`,
          '@/composables/useRealtimeSocket': `export const useRealtimeSocket = () => ${fixture}.realtime;`,
          '@/composables/useChatTyping': `export const useChatTyping = () => ({ stop() {}, edit() {}, receive() {}, reset() {} });`,
          '@/composables/useDirectMessageViewport': `export const useDirectMessageViewport = () => {};`,
          '@/composables/useWebRtcCalls': `export const useWebRtcCalls = () => ({});`,
          '@/composables/useB13MediaUpload': `export const useB13MediaUpload = () => ({ isEnabled: { value: false }, activeProgress: { value: null }, uploadMediaFile: async () => ({}), resetProgress: () => {} });`
        };
        const custom = {
          isB22ChatDiscoveryEnabled: '() => false',
          isB23AiReadingEnabled: '() => false',
          v2UploadMedia: `(form, signal) => ${fixture}.upload(form, signal)`,
          v2CreateChatMessage: `(channel, payload) => ${fixture}.send(channel, payload)`,
          v2CreateDirectMessage: `(conversation, payload) => ${fixture}.send(conversation, payload)`,
          v2ListDirectConversations: `query => ${fixture}.listConversations(query)`,
          v2ListChatMessages: `(...args) => ${fixture}.listMessages(...args)`,
          v2ListDirectMessages: `(...args) => ${fixture}.listDirect(...args)`,
          v2GetDirectReadStatus: `id => ${fixture}.getRead(id)`,
          v2SetChatReadStatus: `(...args) => ${fixture}.setRead(...args)`,
          v2SetDirectReadStatus: `(...args) => ${fixture}.setDirectRead(...args)`,
          mapV2DirectConversationMember: 'row => ({ id: row.participant.user_id })',
          reconcileDirectHistory: '(items, retained) => [...retained, ...items]',
          notificationTargetId: 'Number',
          mapV2ChatMessage: 'message => ({ id: message.message_id, author: { id: message.author?.user_id } })',
          mergeDirectMessages: '(messages, updates) => [...messages, ...updates]',
          replaceChatMessage: '(messages, message) => [...messages, message]'
        };
        const names = [...new Set(
          imports
            .filter(match => match[2] === path)
            .flatMap(match => match[1].split(','))
            .map(name => name.trim())
            .filter(name => name && !/^type\s+/.test(name))
            .map(name => name.split(/\s+as\s+/)[0].trim())
        )];
        return {
          contents: stubs[path] ?? (path.endsWith('.vue') ? 'export default {};' :
            names.map(name => `export const ${name} = ${custom[name] ?? '{}'};`).join('\n'))
        };
      });
    }}]
  });
  const url = `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`;
  return (await import(url)).default;
}

const ChatPage = await compileComponent('app/pages/chat.vue');
export const setupContext = { expose() {}, emit() {} };

export function channelFixture(t) {
  const preferences = reactive({ user: { id: 42 }, authSession: { sessionId: 'session' } });
  const fixture = {
    commandSearch: ref(null),
    errors: [],
    route: { query: {} },
    listConversations: async () => ({ items: [], meta: { page: 1, has_next: false } }),
    listDirect: async () => ({ items: [], meta: { page: 1, has_next: false } }),
    getRead: async id => ({ conversation_id: id, unread_count: 0 }),
    store: { preferences, authRevision: () => 0, isAuthCurrent: revision => revision === 0 },
    realtime: { serverReady: ref(false), ownerRevision: ref(0), recoveryRevision: ref(0) }
  };
  globalThis.__privateChatFixture = fixture;
  globalThis.useRuntimeConfig = () => ({ public: {} });
  globalThis.definePageMeta = () => {};
  globalThis.useAppLocale = () => ({ t: key => key });
  globalThis.useLocalePath = () => value => value;
  globalThis.useRoute = () => fixture.route;
  globalThis.useRouter = () => ({ replace: ({ query }) => { fixture.route.query = query; } });
  globalThis.useNuxtApp = () => ({ runWithContext: work => work() });
  const scope = effectScope();
  t.after(() => scope.stop());
  const page = scope.run(() => ChatPage.setup({}, setupContext));
  const state = proxyRefs({ ...page.state, ...page.channelActions, ...page.directActions, ...page.unread });
  state.activeChannel = { id: 7, type: 'text' };
  return { fixture, state, page };
}
