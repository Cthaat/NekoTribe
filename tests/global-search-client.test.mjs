import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileScript, parse } from '@vue/compiler-sfc';
import { build } from 'esbuild';
import * as vue from 'vue';

const root = fileURLToPath(new URL('../', import.meta.url));
const file = 'app/components/GlobalSearchResults.vue';
const { descriptor } = parse(readFileSync(root + file, 'utf8'), { filename: file });
const panel = compileScript(descriptor, { id: 'search-results', inlineTemplate: true });
globalThis.__searchVue = vue;
const vueExports = Object.keys(vue).filter(name => /^[a-zA-Z_$][\w$]*$/.test(name))
  .map(name => `export const ${name} = globalThis.__searchVue.${name};`).join('\n');
const wrapper = tag => `{setup(_, {slots}) { return () => globalThis.__searchVue.h('${tag}', slots.default?.()); }}`;
const stubs = new Map([
  ['vue', vueExports],
  ['lucide-vue-next', `export const Search = ${wrapper('svg')}, AlertTriangle = Search, ArrowLeft = Search, Hash = Search;`],
  ['vue-router', 'export const useRoute = () => globalThis.__searchRoute;'],
  ['vue-sonner', 'export const toast = {};'],
  ['@/stores/user', 'export const usePreferenceStore = () => globalThis.__searchPreferences;'],
  ['@/services/posts', `
    export const v2ListPosts = () => globalThis.__legacyPosts();
    export const v2BookmarkPost = null, v2CreateRetweet = null, UnconfirmedRetweetError = Error,
      v2DeletePost = null, v2LikePost = null, v2ListTagPosts = null, v2UnlikePost = null, v2UnbookmarkPost = null;`],
  ['@/api/v2/posts', 'export const v2SearchTags = async () => [], v2GetTagAnalytics = async () => null;'],
  ['@/components/TweetList.vue', `export default ${wrapper('div')};`],
  ['@/components/TweetCardSkeleton.vue', `export default ${wrapper('div')};`],
  ['@/components/ui/pagination', 'export const Pagination = {}, PaginationContent = {}, PaginationItem = {}, PaginationNext = {}, PaginationPrevious = {};'],
  ['#components', `export const NuxtLink = ${wrapper('a')};`],
  ['@/components/ui/skeleton', `export const Skeleton = ${wrapper('div')};`],
  ['@/components/ui/button', `export const Button = ${wrapper('button')};`],
  ['@/components/app/AppEmptyState.vue', `export default ${wrapper('aside')};`],
  ['@/composables/useApi', 'export const apiFetch = (...args) => globalThis.__searchRequest(...args);']
]);
const searchPage = 'app/pages/tweet/search/[search].vue';
const pageSfc = parse(readFileSync(root + searchPage, 'utf8'), { filename: searchPage }).descriptor;
const pageScript = compileScript(pageSfc, { id: 'search-page', inlineTemplate: true });
const compiled = await build({
  stdin: { contents: panel.content + '\nexport * from "@/api/v2/global-search"; export {default as Page} from "search-page"; export {authQueueFor} from "@/services/auth-request-queue";', loader: 'ts', resolveDir: root },
  bundle: true, write: false, format: 'esm', platform: 'node', alias: { '@': root + 'app' },
  banner: { js: 'const useNuxtApp = () => globalThis.__searchApp; const useRuntimeConfig = () => globalThis.__searchConfig; const useAppLocale = () => ({t: key => key}); const useLocalePath = () => path => path;' },
  plugins: [{ name: 'search-fixture', setup(builder) {
    builder.onResolve({ filter: /^search-page$/ }, () => ({path: searchPage, namespace: 'sfc'}));
    builder.onResolve({ filter: /GlobalSearchResults\.vue$/ }, () => ({path: file, namespace: 'sfc'}));
    builder.onLoad({ filter: /.*/, namespace: 'sfc' }, ({path}) =>
      ({ contents: path === file ? panel.content : pageScript.content, resolveDir: root, loader: 'ts' }));
    builder.onResolve({ filter: /.*/ }, ({ path }) => stubs.has(path) ? { path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: stubs.get(path) }));
  } }]
});
globalThis.__searchApp = { runWithContext: fn => fn() };
const { default: Panel, Page, authQueueFor, getSearchResults, normalizeSearchTerm, searchHitPath } =
  await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

function detach(node) {
  if (!node.parent) return;
  node.parent.children.splice(node.parent.children.indexOf(node), 1);
  node.parent = null;
}
const renderer = vue.createRenderer({
  createElement: type => ({ type, children: [], props: {} }),
  createText: text => ({ text }), createComment: () => ({}),
  setText: (node, text) => { node.text = text; },
  setElementText: (node, text) => { node.text = text; node.children = []; },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1],
  insert(node, parent, anchor) {
    detach(node);
    const i = anchor ? parent.children.indexOf(anchor) : parent.children.length;
    parent.children.splice(i, 0, node);
    node.parent = parent;
  },
  remove: detach,
  patchProp: (node, key, _, value) => { node.props[key] = value; }
});
const nodes = node => [node, ...(node.children ?? []).flatMap(nodes)];
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick(); };
const hit = (id, label, highlights = []) => ({ id, label, highlights });
function response(sections, nextCursor = null) {
  return { code: 200, message: 'ok', data: {
    sections: { posts: [], users: [], groups: [], tags: [], ...sections },
    counts: { posts: 0, users: 0, groups: 0, tags: 0, ...Object.fromEntries(
      Object.entries(sections).map(([kind, items]) => [kind, items.length])) }
  }, meta: { limit: 20, next_cursor: nextCursor } };
}

test('opaque cursor limit remains 2048 UTF-16 units independently of search term length', async t => {
  const signal = new AbortController().signal;
  const cursor = '🐈'.repeat(1024);
  t.after(() => { delete globalThis.__searchRequest; });
  globalThis.__searchRequest = () => response({}, cursor);
  assert.equal((await getSearchResults('cat', null, signal)).nextCursor, cursor);
  globalThis.__searchRequest = () => response({}, cursor + 'x');
  await assert.rejects(getSearchResults('cat', null, signal), error =>
    error.issues?.some(issue => issue.path.join('.') === 'meta.next_cursor'));
});

test('normalization counts NFC Unicode scalars and resource routes use canonical IDs', () => {
  assert.equal(normalizeSearchTerm('\u0085Cafe\u0301\u3000'), 'Café');
  assert.equal(normalizeSearchTerm('🐈'.repeat(100)), '🐈'.repeat(100));
  for (const value of ['\t ', '🐈'.repeat(101), '\uD800']) assert.equal(normalizeSearchTerm(value), null);
  assert.equal(searchHitPath('posts', '9007199254740993'), null);
  assert.equal(searchHitPath('users', '10'), '/user/10/profile');
  assert.equal(searchHitPath('tags', 'C#'), '/tweet/search/%23C%23');
  assert.equal(searchHitPath('groups', '1'), null);
});

test('renders ordered sections, scalar highlights, opaque continuation, failures and manual retry', async () => {
  const requests = [];
  globalThis.__searchRequest = (path, options) => new Promise((resolve, reject) => {
    requests.push({ path, ...options, resolve, reject });
  });
  const host = { children: [] };
  const ui = renderer.createApp(Panel, { query: ' Cat ' });
  ui.mount(host);
  const find = pred => nodes(host).find(pred);
  const button = key => find(n => n.type === 'button' && nodes(n).some(child => child.text === key));
  assert(find(n => n.props?.role === 'status'));
  assert.equal(requests[0].path, '/api/v2/search');
  assert.deepEqual(requests[0].query, { q: 'Cat', limit: 20 });
  const token = 'issued.continuation';
  requests[0].resolve(response({
    posts: [hit('2', '🐈Cat猫CAT', [{ start: 1, end: 4 }, { start: 5, end: 8 }])],
    users: [hit('10', '<cat>')], groups: [hit('1', 'Cats')], tags: [hit('cat', 'cat')]
  }, token));
  await flush();
  assert.deepEqual(nodes(host).filter(n => n.type === 'mark').map(n => nodes(n).map(child => child.text ?? '').join('')), ['Cat', 'CAT']);
  assert.deepEqual(nodes(host).filter(n => n.type === 'a').map(n => n.props.to),
    ['/tweet/2', '/user/10/profile', '/tweet/search/%23cat']);
  assert(find(n => n.text === '<cat>'));
  assert.equal(nodes(host).filter(n => n.type === 'section').length, 4);
  button('common.next').props.onClick();
  assert.deepEqual(requests[1].query, { q: 'Cat', limit: 20, cursor: token });
  requests[1].reject(new Error('503'));
  await flush();
  assert(find(n => n.props?.role === 'alert'));
  assert.equal(find(n => n.type === 'a'), undefined);
  button('common.retry').props.onClick();
  assert.deepEqual(requests[2].query, requests[1].query);
  requests[2].resolve(response({}));
  await flush();
  assert(find(n => n.props?.title === 'globalSearch.noResults'));
  assert.equal(button('common.next'), undefined);
  button('common.prev').props.onClick();
  ui.unmount();
  assert.equal(requests[3].signal.aborted, true);
  requests[3].resolve(response({ posts: [hit('2', 'old viewer')] }));
  await flush();
  assert.equal(find(n => n.text === 'old viewer'), undefined);
});

test('existing search route gates service activation and replaces cursors when the account changes', async () => {
  globalThis.__searchPreferences = vue.reactive({ isLoggedIn: true });
  globalThis.__searchRoute = vue.reactive({ path: '/tweet/search/cat', params: { search: 'cat' }, query: { scope: 'all' } });
  globalThis.__searchConfig = { public: { globalSearchEnabled: false } };
  let legacy = 0;
  globalThis.__legacyPosts = () => { legacy++; return { items: [], total: 0 }; };
  const requests = [];
  globalThis.__searchRequest = (_, options) => new Promise(resolve => requests.push({ ...options, resolve }));
  function mount() {
    const host = { children: [] };
    const ui = renderer.createApp(Page);
    ui.component('NuxtLink', { setup: (_, { slots }) => () => vue.h('a', slots.default?.()) });
    ui.component('RetweetModal', {});
    ui.mount(host);
    return { ui, host };
  }
  const legacyView = mount();
  await flush();
  assert.equal(legacy, 1);
  assert.equal(requests.length, 0);
  legacyView.ui.unmount();

  globalThis.__searchConfig.public.globalSearchEnabled = true;
  const { ui, host } = mount();
  await flush();
  assert.equal(legacy, 1);
  assert.equal(requests.length, 1);
  const queue = authQueueFor(globalThis.__searchApp);
  let finishChange;
  const change = queue.runIdentityChange(() => new Promise(resolve => { finishChange = resolve; }));
  await flush();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve(response({ posts: [hit('1', 'previous account')] }));
  await flush();
  assert(!nodes(host).some(node => node.text === 'previous account'));
  finishChange();
  await change;
  await flush();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].query, { q: 'cat', limit: 20 });
  globalThis.__searchRoute.params.search = 'owl';
  await flush();
  assert.equal(requests[1].signal.aborted, true);
  assert.deepEqual(requests[2].query, { q: 'owl', limit: 20 });
  globalThis.__searchPreferences.isLoggedIn = false;
  await flush();
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(requests.length, 3);
  ui.unmount();
});
