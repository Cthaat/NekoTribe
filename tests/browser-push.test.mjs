import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { checkBrowserReceipt } from '../app/services/b31-push-check.ts';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  ensurePushWorker, confirmsPushDeletion, detachBrowserSubscription, pushHost, saveBrowserSubscription, watchPushSession
} from '../app/services/b31-browser-push.ts';

const endpoint = 'https://push.example.org/device/opaque?secret=hidden';
const key = new Uint8Array(65);
key[0] = 4;
const sub = { endpoint, options: { applicationServerKey: key.slice().buffer }, toJSON: () => ({ keys: { p256dh: 'public', auth: 'private' } }) };
const record = { id: 'device', userId: 7, endpoint };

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

test('redacted Web Push origins require a matching full endpoint digest for renewal', async () => {
  const manager = { getSubscription: async () => sub, subscribe: assert.fail };
  const signal = new AbortController().signal;
  const safe = { ...record, platform: 'web_push', endpoint: new URL(endpoint).origin,
    endpointHash: createHash('sha256').update(endpoint).digest('hex') };
  assert.equal(await saveBrowserSubscription(manager, key, 7, [safe], signal, async () => safe), safe);
  await assert.rejects(saveBrowserSubscription(manager, key, 7, [{ ...safe, endpointHash: 'a'.repeat(64) }],
    signal, assert.fail), /UNLINKED/);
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

test('refuse rotated keys and never report success after a change during save', async () => {
  const changed = { ...sub, options: { applicationServerKey: new Uint8Array(65).buffer } };
  for (const existing of [changed, { ...sub, options: {} }]) {
    const manager = { getSubscription: async () => existing, subscribe: assert.fail };
    await assert.rejects(saveBrowserSubscription(manager, key, 7, [record],
      new AbortController().signal, assert.fail), /VAPID_CHANGED/);
  }
  for (const after of [null, changed, { ...sub, endpoint: 'other' },
    { ...sub, toJSON: () => ({ keys: { p256dh: 'public', auth: 'new' } }) }]) {
    let device = sub;
    const manager = { getSubscription: async () => device, subscribe: assert.fail };
    await assert.rejects(saveBrowserSubscription(manager, key, 7, [record],
      new AbortController().signal, async () => { device = after; return record; }), /DEVICE_CHANGED/);
  }
});

const origin = 'https://community.example';

function install(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

test('worker setup checks ownership, times out and cancels without touching another scope', async t => {
  install(t, 'location', { origin });
  const active = { scriptURL: origin + '/sw-push.js', state: 'activated' };
  const reg = { scope: origin + '/', active };
  const scope = new AbortController();
  const container = { getRegistration: async () => reg, register: async () => reg };
  assert.equal(await ensurePushWorker(container, scope.signal), reg);
  for (const conflict of [{ ...reg, scope: origin + '/other/' },
    { ...reg, waiting: { scriptURL: origin + '/different.js' } }]) {
    let touched = false;
    await assert.rejects(ensurePushWorker({ getRegistration: async () => conflict,
      register() { touched = true; } }, scope.signal), /WORKER_UNAVAILABLE/);
    assert.equal(touched, false);
  }
  container.register = () => new Promise(() => {});
  await assert.rejects(ensurePushWorker(container, scope.signal, 5), /WORKER_UNAVAILABLE/);
  const pending = ensurePushWorker(container, scope.signal);
  scope.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
});

test('browser receipt is bound to the initiating tab, nonce, owner and live keys', async t => {
  install(t, 'location', { origin });
  const container = new EventTarget();
  const worker = {
    scriptURL: origin + '/sw-push.js',
    postMessage({ kind }, [port]) {
      assert.equal(kind, 'nekotribe-push-check-v1');
      port.postMessage('test-tab');
      port.close();
    }
  };
  container.controller = worker;
  install(t, 'navigator', { serviceWorker: container });
  const local = { ...record, id: 'a'.repeat(32) };
  const expected = 'b'.repeat(32);
  for (const mode of ['ok', 'abort', 'owner', 'controller', 'changed']) {
    const scope = new AbortController();
    let device = sub;
    const pending = checkBrowserReceipt(local, key, scope.signal, ticket => {
      const fields = ticket.split('.');
      assert.deepEqual(fields.slice(0, 4), ['v1', '7', local.id, 'test-tab']);
      assert.match(fields[4], /^[a-f0-9]{32}$/);
      const digest = createHash('sha256').update([fields.slice(0, 6).join('.'), endpoint, 'public',
        'private', Buffer.from(key).toString('base64url')].join('\n')).digest('hex');
      assert.equal(fields[6], digest);
      assert.ok(!ticket.includes('opaque') && !ticket.includes('private'));
      const emit = (source, nonce, receipt) => container.dispatchEvent(Object.assign(new Event('message'), {
        origin, source, data: { kind: 'nekotribe-push-check-v1', nonce, receipt }
      }));
      emit({}, fields[4], 'c'.repeat(32));
      emit(worker, 'wrong', 'd'.repeat(32));
      if (mode === 'abort') scope.abort();
      if (mode === 'controller') container.dispatchEvent(new Event('controllerchange'));
      if (mode === 'changed') device = null;
      emit(worker, fields[4], expected);
    }, async () => [mode === 'owner' ? { ...local, userId: 8 } : local], async () => device);
    if (mode === 'ok') assert.equal(await pending, expected);
    else await assert.rejects(pending, /CHECK_/);
  }
});

test('worker never broadcasts or persists a probe, including malformed and expired requests', async () => {
  const events = {}, alerts = [], messages = [];
  const self = {
    location: { origin },
    addEventListener: (name, fn) => { events[name] = fn; },
    registration: { showNotification: (title, options) => alerts.push({ title, options }) },
    clients: {
      matchAll: assert.fail,
      get: async id => {
        assert.equal(id, 'tab-1');
        return { type: 'window', url: origin + '/account/settings', postMessage: data => messages.push(data) };
      }
    }
  };
  runInNewContext(readFileSync(new URL('../public/sw-push.js', import.meta.url), 'utf8'), { self, URL });
  const request = { kind: 'nekotribe-push-check-v1', client: 'tab-1', nonce: 'c'.repeat(32),
    receipt: 'b'.repeat(32), deadline: Math.floor(Date.now() / 1000) + 100, url: '/tweet/77' };
  let tab;
  events.message({ origin, source: { type: 'window', id: request.client },
    ports: [{ postMessage: id => { tab = id; } }], data: { kind: request.kind } });
  assert.equal(tab, request.client);
  for (const data of [{ ...request, deadline: 0 }, { ...request, receipt: 'bad' }, request]) {
    let pending;
    events.push({ data: { json: () => data }, waitUntil(promise) { pending = promise; } });
    await pending;
  }
  assert.equal(messages.length, 1);
  assert.equal(messages[0].receipt, request.receipt);
  assert.deepEqual(JSON.parse(JSON.stringify(alerts)), [{ title: 'NekoTribe', options: { data: { url: '/' } } }]);
});
