import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '@vue/compiler-sfc';
import { transform } from 'esbuild';
import { computed, nextTick, reactive, ref, watch } from 'vue';

const component = readFileSync(new URL('../app/components/AppGlobalSearch.vue', import.meta.url), 'utf8');
const source = parse(component).descriptor.scriptSetup.content.replace(/^import[\s\S]*? from ['"][^'"]+[''];\r?\n/gm, '');
const { code } = await transform(source, { loader: 'ts' });
const fixture = new Function('computed', 'nextTick', 'ref', 'vueWatch', 'ownerQueue',
  'v2SearchUsers', 'v2RecommendedUsers', 'routeQuery', 'user', 'localStorage', 'getSearchHistory', `
  const useRoute = () => ({path: '/feed', params: {}, query: routeQuery});
  const useAppLocale = () => ({t: key => key, locale: ref('en')});
  const useLocalePath = () => value => value;
  const useNuxtApp = () => ({});
  const usePreferenceStore = () => ({preferences: {user}});
  const authQueueFor = () => ownerQueue;
  const cleanups = [];
  const watch = (...args) => cleanups.push(vueWatch(...args));
  const mountCallbacks = [];
  const onMounted = fn => mountCallbacks.push(fn);
  const onBeforeUnmount = fn => cleanups.push(fn);
  let timer;
  const setTimeout = fn => { timer = fn; return 1; };
  const clearTimeout = () => { timer = undefined; };
  ${code}
  mountCallbacks.forEach(fn => fn());
  return {close: () => cleanups.forEach(fn => fn()), searchQuery, users, showingRecommendations,
    recentSearches, loadRecentSearches, saveRecentSearch, removeRecentSearch, clearRecentSearches,
    showRecommendations, isSearchingUsers, isPopoverOpen, fireTimer: () => timer?.()};
`);

function open({ search, recommendations, people, storage, history }) {
  const user = reactive({id:42});
  let notify;
  const queue = {
    revision: 0,
    isIdentityChanging: false,
    subscribe(listener) {
      notify = listener;
      return () => { notify = undefined; };
    }
  };
  const view = fixture(computed, nextTick, ref, watch, queue, search, recommendations, { people }, user, storage, history);
  return { view, user, changeAccount() { queue.revision++; notify(); } };
}

test('offline history drops the shared key and isolates sign-in, removal, clearing and logout', t => {
  const legacy = 'nekotribe.recentSearches';
  const disk = new Map([[legacy, '["unowned"]']]);
  const storage = {
    getItem: key => disk.get(key),
    setItem: (key,value) => disk.set(key,value),
    removeItem: key => disk.delete(key)
  };
  const { view, user } = open({ storage, history: async () => [] });
  t.after(view.close);
  assert.equal(disk.size,0);
  view.saveRecentSearch('alice');
  disk.set(legacy,'["unowned"]');
  user.id = 43;
  assert.equal(disk.has(legacy),false);
  assert.deepEqual(view.recentSearches.value,[]);
  view.loadRecentSearches();
  assert.deepEqual(view.recentSearches.value,[]);
  view.saveRecentSearch('bob');
  view.saveRecentSearch('other');
  view.removeRecentSearch('other');
  user.id = 0;
  view.saveRecentSearch('guest');
  view.loadRecentSearches();
  assert.deepEqual(view.recentSearches.value,[]);
  assert.deepEqual([...disk.values()],['["alice"]','["bob"]']);
  user.id = 43;
  view.loadRecentSearches();
  assert.deepEqual(view.recentSearches.value,['bob']);
  view.clearRecentSearches();
  user.id = 42;
  view.loadRecentSearches();
  assert.deepEqual(view.recentSearches.value,['alice']);
  assert.equal(disk.size,1);
});

test('late history cannot repopulate a changed account, new session or cleared list', async t => {
  const requests = [];
  const { view, user, changeAccount } = open({ history: () => new Promise(resolve => requests.push(resolve)) });
  t.after(view.close);
  for (const reset of [() => { user.id = 43; }, changeAccount, view.clearRecentSearches]) {
    view.loadRecentSearches();
    reset();
    requests.shift()([{query:'old'}]);
    await nextTick();
    assert.deepEqual(view.recentSearches.value,[]);
  }
  view.loadRecentSearches();
  requests.shift()([{query:'current'}]);
  await nextTick();
  assert.deepEqual(view.recentSearches.value,['current']);
});

test('a command palette people search opens the existing user results', async () => {
  const { view } = open({
    people: '  example  ',
    search: async query => { assert.equal(query.q, 'example'); return { items: [{ id: 8 }] }; }
  });
  try {
    assert.equal(view.searchQuery.value, 'example');
    assert.equal(view.isPopoverOpen.value, true);
    view.fireTimer();
    await nextTick();
    assert.deepEqual(view.users.value, [{ id: 8 }]);
  } finally { view.close(); }
});

test('typing switches from recommendations to user search and discards the older list', async () => {
  let finishRecommendation;
  const oldList = new Promise(resolve => { finishRecommendation = resolve; });
  const { view } = open({
    recommendations: limit => { assert.equal(limit, 6); return oldList; },
    search: async query => { assert.equal(query.q, 'alice'); return { items: [{ id: 2 }] }; }
  });
  try {
    view.showRecommendations();
    assert.equal(view.showingRecommendations.value, true);
    view.searchQuery.value = 'alice';
    view.fireTimer();
    await nextTick();
    finishRecommendation([{ id: 1 }]);
    await nextTick();
    assert.deepEqual(view.users.value, [{ id: 2 }]);
    assert.equal(view.showingRecommendations.value, false);
    assert.equal(view.isSearchingUsers.value, false);
  } finally { view.close(); }
});

test('changing accounts clears visible users and cancels both pending and delayed work', async () => {
  let finishSearch;
  let reads = 0;
  const pending = new Promise(resolve => { finishSearch = resolve; });
  const { view, changeAccount } = open({
    recommendations: async () => [{ id: 3 }],
    search: () => { reads++; return pending; }
  });
  try {
    view.showRecommendations();
    await nextTick();
    assert.deepEqual(view.users.value, [{ id: 3 }]);
    view.searchQuery.value = 'cancel before dispatch';
    changeAccount();
    view.fireTimer();
    assert.equal(reads, 0);
    view.searchQuery.value = 'cancel during request';
    view.fireTimer();
    assert.equal(reads, 1);
    changeAccount();
    finishSearch({ items: [{ id: 4 }] });
    await nextTick();
    assert.deepEqual(view.users.value, []);
    assert.equal(view.isPopoverOpen.value, false);
  } finally { view.close(); }
});
