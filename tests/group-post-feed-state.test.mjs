import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { effectScope, nextTick } from 'vue';

const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../app/composables/useGroupPostFeed.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
  plugins: [{ name: 'offline-feed', setup(builder) {
    builder.onResolve({ filter: /^vue$/ }, () => ({ path: import.meta.resolve('vue'), external: true }));
    builder.onResolve({ filter: /^(?:@\/|~\/|vue-sonner)/ }, () => ({ path: 'services', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
      export const usePreferenceStore = () => globalThis.feedOwner;
      export const authQueueFor = () => ({ isIdentityChanging: false });
      export const listJoinedGroupPostFeed = query => globalThis.readFeed(query);
      export const toast = { error: () => {} };
      export const v2CreateReport = null, deleteGroupPost = null,
        setGroupPostPinStatus = null, setGroupPostLikeStatus = null;
    ` }));
  } }]
});
const { useGroupPostFeed } = await import('data:text/javascript;base64,' +
  Buffer.from(compiled.outputFiles[0].text).toString('base64'));

function setup(t) {
  const requests = [];
  let revision = 1;
  globalThis.useAppLocale = () => ({ t: key => key });
  globalThis.useLocalePath = () => path => path;
  globalThis.useNuxtApp = () => ({});
  globalThis.feedOwner = {
    authRevision: () => revision,
    isAuthCurrent: captured => captured === revision
  };
  globalThis.readFeed = query => {
    const pending = Promise.withResolvers();
    requests.push({ ...pending, query });
    return pending.promise;
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  return { feed: scope.run(useGroupPostFeed), requests, changeOwner: () => revision++ };
}

const result = id => ({ posts: [{ id }], groups: [{ id }], total: 1, hasNext: false });

test('a new group filter wins over a late response from the previous feed', async t => {
  const { feed, requests } = setup(t);
  const first = feed.refreshPosts();
  feed.selectedGroupId.value = '9';
  feed.selectedType.value = 'pinned';
  await nextTick();
  assert.deepEqual(requests[1].query, { groupId: 9, type: 'pinned', page: 1, pageSize: 10 });
  requests[1].resolve(result(9));
  await requests[1].promise;
  requests[0].resolve(result(2));
  await first;
  assert.deepEqual(feed.posts.value, [{ id: 9 }]);
  assert.equal(feed.loading.value, false);
});

test('an account reset clears group and post data and invalidates ongoing pagination', async t => {
  const { feed, requests, changeOwner } = setup(t);
  const first = feed.refreshPosts();
  requests[0].resolve({ ...result(3), hasNext: true });
  await first;
  const older = feed.handleLoadMore();
  assert.equal(requests[1].query.page, 2);
  changeOwner();
  feed.resetFeed();
  requests[1].resolve(result(4));
  await older;
  assert.deepEqual(feed.posts.value, []);
  assert.deepEqual(feed.groups.value, []);
  assert.equal(feed.total.value, 0);
  assert.equal(feed.loadingMore.value, false);
});
