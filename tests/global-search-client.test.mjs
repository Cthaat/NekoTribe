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
  ['lucide-vue-next', 'export const Search = {};'],
  ['#components', `export const NuxtLink = ${wrapper('a')};`],
  ['@/components/ui/skeleton', `export const Skeleton = ${wrapper('div')};`],
  ['@/components/ui/button', `export const Button = ${wrapper('button')};`],
  ['@/components/app/AppEmptyState.vue', `export default ${wrapper('aside')};`],
  ['@/composables/useApi', 'export const apiFetch = (...args) => globalThis.__searchRequest(...args);']
]);
const compiled = await build({
  stdin: { contents: panel.content + '\nexport * from "@/api/v2/global-search";', loader: 'ts', resolveDir: root },
  bundle: true, write: false, format: 'esm', platform: 'node', alias: { '@': root + 'app' },
  banner: { js: 'const useNuxtApp = () => ({runWithContext: fn => fn()}); const useAppLocale = () => ({t: key => key}); const useLocalePath = () => path => path;' },
  plugins: [{ name: 'search-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) => stubs.has(path) ? { path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: stubs.get(path) }));
  } }]
});
const { default: Panel, normalizeSearchTerm, searchHitPath } =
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
