import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const built = await build({
  stdin: {
    contents: `
      export * from './server/services/b31/push-subscriptions.ts';
      export * from './server/services/b31/notification-preferences.ts';
      export * from './server/utils/b31-draft.ts';
    `,
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
});
const b31 = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);

const VALID_KEYS = {
  p256dh: 'BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE',
  auth: 'IiIiIiIiIiIiIiIiIiIiIg'
};

test('B3.1 handlers default on and respect NUXT_B31_ENABLE=0', () => {
  const prev = process.env.NUXT_B31_ENABLE;
  try {
    delete process.env.NUXT_B31_ENABLE;
    assert.equal(b31.b31DraftEnabled(), true);
    assert.equal(b31.b31PushPrefsNitroHandlers(import.meta.url).length, 5);
    process.env.NUXT_B31_ENABLE = '0';
    assert.equal(b31.b31DraftEnabled(), false);
    assert.deepEqual(b31.b31PushPrefsNitroHandlers(import.meta.url), []);
    process.env.NUXT_B31_ENABLE = '1';
    assert.equal(b31.b31DraftEnabled(), true);
    assert.equal(b31.b31PushPrefsNitroHandlers(import.meta.url).length, 5);
  } finally {
    if (prev === undefined) delete process.env.NUXT_B31_ENABLE;
    else process.env.NUXT_B31_ENABLE = prev;
  }
});

test('Push endpoint validator enforces HTTPS and SSRF rules', () => {
  for (const okUrl of [
    'https://fcm.googleapis.com/fcm/send/example-token-01',
    'https://updates.push.services.mozilla.com/wpush/v2/example-token-02',
    'https://web.push.apple.com:443/QExampleToken03'
  ]) {
    assert.ok(b31.validatePushEndpoint(okUrl).startsWith('https://'), okUrl);
  }
  for (const badUrl of [
    'http://fcm.googleapis.com/fcm/send/insecure',
    'https://user:pass@fcm.googleapis.com/fcm/send/creds',
    'https://127.0.0.1/push',
    'https://10.0.0.5/push',
    'https://172.16.0.1/push',
    'https://192.168.1.10/push',
    'https://100.64.0.1/push',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/push',
    'https://[::ffff:127.0.0.1]/push',
    'https://[fc00::1]/push',
    'https://[fe80::1]/push',
    'https://localhost/push',
    'https://push.service.local/notify',
    'https://push.cluster.internal/notify',
    'https://8.8.8.8/push',
    'https://fcm.googleapis.com:8443/fcm/send/custom-port'
  ]) {
    assert.throws(() => b31.validatePushEndpoint(badUrl), err => err?.data?.code === 42201, badUrl);
  }
});

test('Push keys, max-10 quota, idempotent upsert, and owner-only delete', () => {
  for (const badKeys of [
    { p256dh: 'AxERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE', auth: VALID_KEYS.auth },
    { p256dh: 'short', auth: VALID_KEYS.auth },
    { p256dh: VALID_KEYS.p256dh, auth: 'short' }
  ]) {
    assert.throws(() => b31.validatePushKeys(badKeys), err => err?.data?.code === 42201);
  }

  const store = b31.createPushSubscriptionStore();
  const first = store.upsert(1, { endpoint: 'https://fcm.googleapis.com/fcm/send/ep-0', keys: VALID_KEYS });
  const idem = store.upsert(1, { endpoint: 'https://fcm.googleapis.com/fcm/send/ep-0', keys: VALID_KEYS });
  assert.equal(idem.id, first.id);
  for (let i = 1; i < 10; i++) {
    store.upsert(1, { endpoint: `https://fcm.googleapis.com/fcm/send/ep-${i}`, keys: VALID_KEYS });
  }
  assert.equal(store.list(1).length, 10);
  assert.throws(
    () => store.upsert(1, { endpoint: 'https://fcm.googleapis.com/fcm/send/ep-10', keys: VALID_KEYS }),
    err => err?.data?.code === 42201
  );
  assert.throws(() => store.remove(2, first.id), err => err?.data?.code === 40401);
  assert.deepEqual(store.remove(1, first.id), { deleted: true, id: first.id });
});

test('a canonical push endpoint has one owner until explicit removal', () => {
  const store = b31.createPushSubscriptionStore();
  const input = { endpoint: 'https://PUSH.example.org.:443/Device?a=B#ignore', keys: VALID_KEYS };
  const first = store.upsert(7, input);
  assert.equal(first.endpoint, 'https://push.example.org');
  assert.match(first.endpointHash, /^[a-f0-9]{64}$/);
  const normalized = 'https://push.example.org/Device?a=B';
  assert.throws(() => store.upsert(8, { ...input, endpoint: normalized, userAgent: 'other' }),
    err => err?.data?.code === 42201);
  assert.deepEqual(store.list(7), [first]);
  assert.deepEqual(store.list(8), []);
  assert.equal(store.upsert(7, { ...input, endpoint: normalized }).id, first.id);
  store.remove(7, first.id);
  assert.notEqual(store.upsert(8, input).id, first.id);
});

test('native tokens share the browser quota, reject mixed credentials and never appear in receipts', () => {
  const store = b31.createPushSubscriptionStore();
  const invalid = err => err.data?.code === 42201;
  const apns = { platform: 'apns', deviceToken: 'AB'.repeat(32) };
  const fcm = { platform: 'fcm', deviceToken: 'a:B_-'.repeat(800) };
  for (const input of [{ ...apns, keys: VALID_KEYS }, { ...fcm, endpoint: 'https://example.com' },
    { ...fcm, deviceToken: fcm.deviceToken + 'z' }, { ...apns, deviceToken: 'g'.repeat(64) },
    { ...fcm, deviceToken: 'a/b' }, { ...fcm, platform: null }, { ...fcm, platform: 'web_push' }]) {
    assert.throws(() => store.upsert(4, input), invalid);
  }
  const first = store.upsert(4, { ...apns, userAgent: apns.deviceToken });
  assert.equal(store.upsert(4, { ...apns, deviceToken: apns.deviceToken.toLowerCase() }).id, first.id);
  assert.equal(store.upsert(4, fcm).hasDeviceToken, true);
  assert.throws(() => store.upsert(5, fcm), invalid);
  for (const row of store.list(4)) {
    assert.equal(row.endpoint, '');
    assert.equal(row.userAgent, '');
    assert.equal(row.endpointHash, null);
    assert.ok(!('deviceToken' in row || 'p256dh' in row || 'auth' in row));
  }
  for (let i = 0; i < 8; i++) store.upsert(4, { endpoint: 'https://push.example.com/' + i, keys: VALID_KEYS });
  assert.throws(() => store.upsert(4, { ...fcm, deviceToken: 'another' }), invalid);
  assert.equal(store.upsert(4, apns).id, first.id);
  store.remove(4, first.id);
  assert.notEqual(store.upsert(5, apns).id, first.id);
});

test('Notification preferences validate IANA timezone and overnight quiet hours', () => {
  const store = b31.createNotificationPreferencesStore();
  assert.throws(
    () => store.patch(7, { timezone: 'Mars/Olympus_Mons' }),
    err => err?.data?.code === 42201
  );
  assert.throws(
    () => store.patch(7, { quietStart: '25:00' }),
    err => err?.data?.code === 42201
  );
  const prefs = store.patch(7, {
    quietHoursEnabled: true,
    quietStart: '22:00',
    quietEnd: '07:00',
    timezone: 'Asia/Shanghai',
    mentions: false
  });
  assert.equal(prefs.mentions, false);
  assert.equal(b31.isInQuietHours('2026-12-01T15:30:00Z', prefs), true);
  assert.equal(b31.isInQuietHours('2026-12-01T22:59:00Z', prefs), true);
  assert.equal(b31.isInQuietHours('2026-12-01T23:00:00Z', prefs), false);
  assert.equal(
    b31.isInQuietHours('2026-12-01T15:30:00Z', { ...prefs, quietHoursEnabled: false }),
    false
  );
});

test('community alert gates preserve security events and use local time across DST', () => {
  const prefs = { PUSH_ENABLED: 1, QUIET_HOURS_ENABLED: 0 };
  for (const [type, column] of Object.entries({
    mention: 'MENTIONS', like: 'LIKES', comment: 'REPLIES', reply: 'REPLIES', follow: 'FOLLOWS',
    direct_message: 'DIRECT_MESSAGES', group_invite: 'GROUP_EVENTS', group_post: 'GROUP_EVENTS',
    group_comment: 'GROUP_EVENTS'
  })) {
    assert.equal(b31.isCommunityAlert(type), true, type);
    assert.equal(b31.allowsCommunityAlert(type, { ...prefs, [column]: 1 }), true, type);
    assert.equal(b31.allowsCommunityAlert(type, { ...prefs, [column]: 0 }), false, type);
  }
  assert.equal(b31.isCommunityAlert('login_alert'), false);
  assert.equal(b31.allowsCommunityAlert('retweet', { ...prefs, PUSH_ENABLED: 0 }), false);
  const window = { ...prefs, QUIET_HOURS_ENABLED: 1, QUIET_START: '08:00', QUIET_END: '09:00', TIMEZONE: 'America/New_York' };
  const allowed = date => b31.allowsCommunityAlert('retweet', window, new Date(date));
  assert.equal(allowed('2026-01-01T12:30Z'), true);
  assert.equal(allowed('2026-07-01T12:00Z'), false);
  assert.equal(allowed('2026-07-01T12:30Z'), false);
  assert.equal(allowed('2026-07-01T13:00Z'), true);
});
