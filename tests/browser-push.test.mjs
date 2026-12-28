import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  confirmsPushDeletion, detachBrowserSubscription, pushHost, saveBrowserSubscription, watchPushSession
} from '../app/services/b31-browser-push.ts';

const endpoint = 'https://push.example.org/device/opaque?secret=hidden';
const sub = { endpoint, toJSON: () => ({ keys: { p256dh: 'public', auth: 'private' } }) };
const record = { id: 'device', userId: 7, endpoint };
const key = new Uint8Array(65);

test('expire a visible panel once even if identity changes before mount', () => {
  for (const mode of ['pending', 'before', 'after']) {
    const listeners = new Set();
    const queue = {
      revision: mode === 'before' ? 2 : 1,
      isIdentityChanging: mode === 'pending',
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    };
    let expired = 0;
    const stop = watchPushSession(queue, 1, () => { expired++; });
    assert.equal(expired, mode === 'after' ? 0 : 1);
    queue.revision++;
    for (const listener of listeners) { listener(); listener(); }
    assert.equal(expired, 1);
    stop();
    assert.equal(listeners.size, 0);
  }
});

test('only a matching owner may renew a browser subscription', async () => {
  const scope = new AbortController();
  const manager = { getSubscription: async () => sub, subscribe: assert.fail };
  for (const records of [[], [{ ...record, userId: 8 }], [{ ...record, endpoint: 'other' }]]) {
    await assert.rejects(saveBrowserSubscription(manager, key, 7, records, scope.signal, assert.fail), /UNLINKED/);
  }
  const result = await saveBrowserSubscription(manager, key, 7, [record], scope.signal, async input => {
    assert.equal(input.endpoint, endpoint);
    return record;
  });
  assert.equal(result, record);
  assert.equal(pushHost(endpoint), 'push.example.org');
  assert.equal(pushHost('unparseable'), '—');
});

test('reject wrong receipts and discard work after switching accounts', async () => {
  const scope = new AbortController();
  const manager = {
    getSubscription: async () => null,
    subscribe: async options => {
      assert.equal(options.userVisibleOnly, true);
      assert.equal(options.applicationServerKey, key);
      return sub;
    }
  };
  await assert.rejects(saveBrowserSubscription(manager, key, 7, [], scope.signal,
    async () => ({ ...record, userId: 8 })), /MISMATCH/);
  manager.subscribe = async () => { scope.abort(); return sub; };
  await assert.rejects(saveBrowserSubscription(manager, key, 7, [], scope.signal, assert.fail),
    error => error.name === 'AbortError');
});

test('removing a registration requires the same id and an explicit boolean', () => {
  assert.equal(confirmsPushDeletion({ deleted: true, id: 'a' }, 'a'), true);
  for (const receipt of [null, 'ok', { id: 'a' }, { id: 'a', deleted: 'true' },
    { id: 'a', deleted: false }, { id: 'b', deleted: true }]) {
    assert.equal(confirmsPushDeletion(receipt, 'a'), false);
  }
});

test('local removal is device specific and requires a second read', async () => {
  let removed = 0;
  const current = { endpoint, unsubscribe: async () => { removed++; return true; } };
  assert.equal(await detachBrowserSubscription('other', async () => current), true);
  assert.equal(removed, 0);
  assert.equal(await detachBrowserSubscription(endpoint, async () => current), false);
  assert.equal(removed, 1);
  assert.equal(await detachBrowserSubscription(endpoint, async () => removed === 1 ? current : null), true);
  assert.equal(removed, 2);
});

test('worker shows generic alerts and checks destinations again when clicked', async () => {
  const origin = 'https://community.example';
  const events = {};
  const opened = [], alerts = [];
  let focused = 0;
  const self = {
    location: { origin },
    addEventListener: (name, fn) => { events[name] = fn; },
    registration: { showNotification: (title, options) => alerts.push({ title, options }) },
    clients: {
      matchAll: async () => [
        { url: origin + '/draft', focus: assert.fail, navigate: assert.fail },
        { url: origin + '/tweet/42', focus: () => { focused++; } }
      ],
      openWindow: url => opened.push(url)
    }
  };
  runInNewContext(readFileSync(new URL('../public/sw-push.js', import.meta.url), 'utf8'), { self, URL });
  let pending;
  const waitUntil = promise => { pending = promise; };
  const click = async url => {
    events.notificationclick({ notification: { close() {}, data: { url } }, waitUntil });
    await pending;
  };
  for (const url of ['//outside.example', '/api/v2/users', '/tweet/2?token=private', '/other', 'https://outside.example']) {
    events.push({ data: { json: () => ({ title: 'hidden', body: 'private', url }) }, waitUntil });
    await pending;
    assert.equal(alerts.at(-1).options.data.url, '/');
    await click(url);
    assert.equal(opened.at(-1), origin + '/');
  }
  events.push({ data: { json() { throw Error(); } }, waitUntil });
  assert.ok(!JSON.stringify(alerts).includes('private'));
  assert.ok(!JSON.stringify(alerts).includes('hidden'));
  await click('/tweet/42');
  assert.equal(focused, 1);
  await click('/user/7/notifications');
  assert.equal(opened.at(-1), origin + '/user/7/notifications');
});
