import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as vue from 'vue';

const root = fileURLToPath(new URL('../', import.meta.url));
globalThis.__unreadVue = vue;
const stubs = new Map([
  ['vue', 'export const {ref, readonly, reactive, computed, watch} = globalThis.__unreadVue;'],
  ['#app', 'export const useNuxtApp = () => globalThis.__unread.app;'],
  ['@/stores/user', 'export const usePreferenceStore = () => globalThis.__unread.preferences;'],
  ['@/composables/useApi', 'export const apiFetch = (...args) => globalThis.__unread.fetch(...args);']
]);
const compiled = await build({
  stdin: { contents: `
    export { default as setup } from './app/plugins/00.unread-summary.client';
    export { captureUnreadAccess } from './app/services/unread-access';
    export { authQueueFor } from './app/services/auth-request-queue';
    export { useRealtimeSocket } from './app/composables/useRealtimeSocket';`, resolveDir: root },
  bundle: true, write: false, platform: 'node', format: 'esm', alias: { '@': root + 'app' },
  define: { 'import.meta.client': 'true' },
  banner: { js: 'const defineNuxtPlugin = fn => fn; const useState = () => globalThis.__unread.view;' },
  plugins: [{ name: 'unread-environment', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) => stubs.has(path) ? { path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: stubs.get(path) }));
  } }]
});
const { setup, authQueueFor, captureUnreadAccess, useRealtimeSocket } = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64')
);
const flush = () => new Promise(resolve => setImmediate(resolve));
const frame = { type: 'unread_summary_invalidated', data: { server_id: 'go-1' }, timestamp: 1 };
const sample = n => ({ code: 200, message: 'ok', meta: null, data: {
  notifications_unread: n, dm_unread: 0, channel_unread: n, mentions_unread: 0,
  group_invites_pending: 1, moderation_pending: n, updated_at: '2026-11-29T00:00:00.000Z'
} });
function fixture(t, enabled = true) {
  const requests = [], sockets = [], cleanups = [];
  globalThis.window = { location: new URL('https://web.test/') };
  globalThis.document = Object.assign(new EventTarget(), {visibilityState: 'visible'});
  globalThis.WebSocket = class {
    constructor() { sockets.push(this); }
    close() {}
    receive(value) { this.onmessage({data: JSON.stringify(value)}); }
  };
  const config = { unreadSummaryEnabled: enabled, apiBase: 'https://go.test', wsUrl: 'wss://shared.test/_ws' };
  const app = { $config: {public: config}, runWithContext: fn => fn(), vueApp: {onUnmount: fn => cleanups.push(fn)} };
  const user = vue.reactive({ id: 7 });
  const view = vue.ref({summary: null, stale: false});
  globalThis.__unread = { app, view, preferences: { preferences: {user}, get isLoggedIn() { return user.id > 0; } },
    fetch: (path, options) => new Promise((resolve, reject) => requests.push({path, options, resolve, reject})) };
  const plugin = setup(app);
  t.after(() => { cleanups.forEach(fn => fn()); useRealtimeSocket().disconnect(); });
  return {config: app.$config.public, user, view, requests, sockets, app, plugin};
}

test('disabled backend uses the existing mailbox without a summary GET or subscription', async t => {
  const {requests, sockets} = fixture(t, false);
  await flush();
  assert.equal(requests.length, 0);
  assert.equal(sockets.length, 0);
});

test('owner hints are coalesced and HTTP replaces every field, including zeros', async t => {
  const {requests, sockets, view} = fixture(t);
  await flush();
  assert.equal(requests[0].path, '/api/v2/sync/unread-summary');
  assert.equal(requests[0].options.cache, 'no-store');
  assert.equal(requests[0].options.query, undefined);
  assert.equal(requests[0].options.body, undefined);
  for (const invalid of [{...frame, extra: 1}, {...frame, data: {...frame.data, dm_unread: 2}}]) sockets[0].receive(invalid);
  requests[0].resolve(sample(5));
  await flush();
  assert.equal(requests.length, 1);
  assert.deepEqual(view.value.summary, sample(5).data);
  sockets[0].receive(frame);
  for (let i = 0; i < 3; i++) sockets[0].receive(frame);
  assert.equal(requests.length, 2);
  requests[1].resolve(sample(4));
  await flush();
  assert.equal(requests.length, 3);
  assert.equal(view.value.summary, null);
  requests[2].resolve(sample(0));
  await flush();
  assert.deepEqual(view.value, {summary: sample(0).data, stale: false});
});

test('account and HTTP-only backend round trips discard earlier successes, errors and socket callbacks', async t => {
  const {requests, sockets, config, view, user, app} = fixture(t);
  await flush();
  requests[0].resolve(sample(5));
  await flush();
  document.dispatchEvent(new Event('visibilitychange'));
  const staleHint = sockets[0].onmessage;
  const oldForbidden = captureUnreadAccess(app, '/api/v2/moderation/dashboard', 'GET');
  config.apiBase = 'https://rust.test';
  assert.equal(view.value.summary, null);
  await flush();
  assert.equal(requests.length, 3);
  user.id = 9;
  await flush();
  user.id = 7;
  config.apiBase = 'https://go.test';
  await flush();
  const last = requests.at(-1);
  last.resolve(sample(0));
  await flush();
  const count = requests.length;
  requests[1].resolve(sample(5));
  requests[2].reject(new Error('503'));
  oldForbidden(403);
  staleHint({data: JSON.stringify(frame)});
  await flush();
  assert.deepEqual(view.value, {summary: sample(0).data, stale: false});
  assert.equal(requests.length, count);
  authQueueFor(app).beginIdentityChange();
  assert.equal(view.value.summary, null);
});

test('returning to the foreground and restoring the broker each reconcile without a hint', async t => {
  const {requests, sockets} = fixture(t);
  await flush();
  requests[0].resolve(sample(1));
  await flush();
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests.length, 1);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests.length, 2);
  requests[1].resolve(sample(2));
  await flush();
  for (const remote_events of ['unavailable', 'connected', 'connected']) {
    sockets[0].receive({type: 'system_notification', timestamp: 1, data: {
      code: 'realtime_status', user_id: 7, server_id: 'go-1', local_presence: true, remote_events
    }});
  }
  assert.equal(requests.length, 3);
});

test('known revocation and superseding reads isolate current failure and retry', async t => {
  const {requests, app, plugin, view} = fixture(t);
  await flush();
  requests[0].resolve(sample(2));
  await flush();
  void plugin.provide.refreshUnreadSummary();
  captureUnreadAccess(app, '/api/v2/moderation/dashboard', 'GET')(403);
  assert.equal(view.value.summary, null);
  requests[2].reject(new Error('503'));
  await flush();
  requests[1].resolve(sample(2));
  await flush();
  assert.deepEqual(view.value, {summary: null, stale: true});
  void plugin.provide.refreshUnreadSummary();
  requests[3].resolve(sample(0));
  await flush();
  assert.deepEqual(view.value, {summary: sample(0).data, stale: false});
});

test('foreground sample age sets the deadline and a hidden tab resumes on visibility', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-29T00:00:01.000Z') });
  const {requests, view} = fixture(t);
  await flush();
  requests[0].resolve(sample(2));
  await flush();
  t.mock.timers.tick(3999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 2);
  document.visibilityState = 'hidden';
  requests[1].resolve(sample(0));
  await flush();
  t.mock.timers.tick(5000);
  assert.equal(requests.length, 2);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests.length, 3);
  assert.equal(view.value.summary.moderation_pending, 0);
});

test('replacement connection discards the old request and retained socket callback', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {requests, sockets, view} = fixture(t);
  await flush();
  const lateHint = sockets[0].onmessage;
  sockets[0].onclose();
  await flush();
  t.mock.timers.tick(3000);
  sockets[1].receive({type: 'system_notification', timestamp: 1, data: {
    code: 'realtime_status', user_id: 7, server_id: 'go-1', local_presence: true, remote_events: 'connected'
  }});
  assert.equal(requests.length, 2);
  requests[1].resolve(sample(0));
  await flush();
  lateHint({data: JSON.stringify(frame)});
  requests[0].reject(new Error('503'));
  await flush();
  assert.deepEqual(view.value, {summary: sample(0).data, stale: false});
  assert.equal(requests.length, 2);
});
