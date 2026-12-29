import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { transformSync } from 'esbuild';
import * as h3 from 'h3';
import jwt from 'jsonwebtoken';
import * as vue from 'vue';
import * as billing from '../server/services/billing/subscription-state-machine.ts';
import * as sessions from '../server/utils/auth-session.ts';
import * as tokens from '../server/utils/auth-session-token.ts';
import * as queues from '../app/services/auth-request-queue.ts';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const secret = randomBytes(32).toString('hex');
const initial = Date.UTC(2026, 0, 1);
const rejects = status => error => error instanceof billing.BillingError && error.statusCode === status;

function sign(event, now = initial, key = secret) {
  const raw = Buffer.isBuffer(event) ? event : Buffer.from(JSON.stringify(event));
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac('sha256', key).update(timestamp + '.').update(raw).digest('hex');
  return [raw, timestamp, signature];
}

function fixture() {
  let now = initial;
  const engine = new billing.SandboxBilling(secret, () => now);
  const order = engine.act(1, 'start').order;
  const event = (status, webhook_event_id = randomUUID()) => ({ order_id: order.id, status, webhook_event_id });
  const send = status => engine.webhook(...sign(event(status), now));
  return { engine, order, event, send, advance(ms) { now += ms; } };
}

test('every directed transition is checked, including terminal states and attempts to reactivate', () => {
  const graph = {
    pending_payment: ['active'],
    active: ['past_due', 'cancel_at_period_end', 'canceled', 'expired'],
    past_due: ['expired', 'canceled'],
    cancel_at_period_end: ['expired', 'canceled'],
    expired: [],
    canceled: [],
  };
  for (const [from, allowed] of Object.entries(graph)) {
    for (const to of Object.keys(graph)) {
      const { engine, send } = fixture();
      if (from !== 'pending_payment') send('active');
      if (!['active', 'pending_payment'].includes(from)) send(from);
      const before = engine.snapshot(1);
      assert.equal(before.order.status, from);
      if (allowed.includes(to)) {
        send(to);
        assert.equal(engine.snapshot(1).order.status, to);
      } else {
        assert.throws(() => send(to), rejects(409), from + ' -> ' + to);
        assert.deepEqual(engine.snapshot(1), before);
      }
    }
  }
});

test('HMAC authenticates the exact bytes and signed timestamp with an inclusive ±300 second window', () => {
  const { engine, event } = fixture();
  const payload = event('active');
  const [raw, time, signature] = sign(payload);
  for (const args of [
    [Buffer.concat([raw, Buffer.from(' ')]), time, signature],
    [raw, String(Number(time) + 1), signature],
    [raw, time, '0'.repeat(64)], [raw, time, 'z'.repeat(64)], [raw, time, signature + '\n'],
    [raw, time, ''], [raw, 'NaN', signature], [raw, time, signature.slice(2)],
    sign(payload, initial, 'different'), sign(payload, initial - 301000), sign(payload, initial + 301000),
  ]) assert.throws(() => engine.webhook(...args), rejects(401));
  assert.equal(engine.snapshot(1).order.status, 'pending_payment');
  assert.deepEqual(engine.webhook(...sign(payload, initial - 300000)), { duplicate: false });
  assert.deepEqual(engine.webhook(...sign(payload, initial + 300000)), { duplicate: true });
  assert.throws(() => engine.webhook(raw, time, 'bad'), rejects(401));
  assert.throws(() => new billing.SandboxBilling('short'), rejects(501));
});

test('concurrent deliveries create one invoice, reject conflicting IDs and never replay against another order', async () => {
  const { engine, event, send } = fixture();
  const payload = event('active', 'retry_001');
  const deliveries = await Promise.all(Array.from({ length: 32 }, async () => {
    await Promise.resolve();
    return engine.webhook(...sign(payload));
  }));
  assert.equal(deliveries.filter(result => !result.duplicate).length, 1);
  const active = engine.snapshot(1);
  assert.equal(active.invoices.length, 1);
  assert.equal(active.invoices[0].amount, 0);
  assert.match(active.invoices[0].reference, /^SB-[a-f0-9]{8}$/);
  assert.throws(() => engine.webhook(...sign(event('canceled', payload.webhook_event_id))), rejects(409));
  assert.deepEqual(engine.snapshot(1), active);
  send('canceled');
  const replacement = engine.act(1, 'start');
  assert.notEqual(replacement.order.id, active.order.id);
  assert.deepEqual(engine.webhook(...sign(payload)), { duplicate: true });
  assert.throws(() => send('active'), rejects(409));
  assert.deepEqual(engine.snapshot(1), replacement);
});

test('quota falls back to Free at expiry, immediately on cancellation or arrears, and never disables BYOK', () => {
  const { engine, order, advance } = fixture();
  assert.equal(engine.snapshot(1).quota.plan, 'Free');
  assert.equal(engine.snapshot(2).order, null);
  assert.throws(() => engine.act(2, 'activate', order.id), rejects(409));
  assert.throws(() => engine.act(1, 'start'), rejects(409));
  assert.throws(() => engine.act(0, 'start'), rejects(403));
  const active = engine.act(1, 'activate', order.id);
  assert.equal(active.order.periodStart, initial);
  assert.equal(active.order.periodEnd, initial + 30 * 86400000);
  assert.equal(active.quota.plan, 'Pro');
  assert.ok(active.quota.actorLimit > active.plans.Free);
  assert.equal(active.quota.byok, true);
  const canceled = engine.act(1, 'cancel', order.id);
  assert.equal(canceled.order.status, 'cancel_at_period_end');
  assert.equal(canceled.quota.plan, 'Pro');
  advance(30 * 86400000 - 1);
  assert.equal(engine.snapshot(1).quota.plan, 'Pro');
  advance(1);
  assert.equal(engine.snapshot(1).order.status, 'expired');
  assert.equal(engine.snapshot(1).quota.plan, 'Free');
  assert.equal(engine.snapshot(1).quota.byok, true);
  assert.equal(billing.resolveSandboxQuota(active.order, active.order.periodEnd).plan, 'Free');
  for (const status of ['canceled', 'past_due']) {
    const f = fixture();
    f.send('active');
    f.send(status);
    assert.equal(f.engine.snapshot(1).quota.plan, 'Free');
  }
});

test('invalid events do not consume a delivery ID, echo request bytes or expose mutable state', () => {
  const { engine, event } = fixture();
  const payload = event('active');
  for (const invalid of [
    Buffer.from('bad-json'), null, { ...payload, status: '__proto__' },
    { ...payload, webhook_event_id: 'x\r\nsecret' }, { ...payload, payment_token: 'private-card' },
  ]) {
    assert.throws(() => engine.webhook(...sign(invalid)), error => {
      assert.doesNotMatch(error.message, /secret|private-card|bad-json/);
      return rejects(400)(error);
    });
  }
  assert.throws(() => engine.webhook(...sign(Buffer.alloc(4097))), rejects(413));
  const result = engine.webhook(...sign(payload));
  const copy = engine.snapshot(1);
  copy.order.status = 'expired';
  copy.invoices[0].amount = 99;
  copy.plans.Pro = 0;
  const original = engine.snapshot(1);
  assert.equal(original.order.status, 'active');
  assert.equal(original.invoices[0].amount, 0);
  assert.ok(original.plans.Pro > 0);
  const serialized = JSON.stringify([engine, original, result]);
  assert.ok(!serialized.includes(secret) && !serialized.includes(payload.webhook_event_id));
  assert.doesNotMatch(serialized, /payment_token|webhook_event_id|signature|rawBody/);
});

// Compile the actual route and page logic, substituting only Nuxt injection and I/O boundaries.
function loadModule(source, modules, globals = {}) {
  const { code } = transformSync(source, { loader: 'ts', format: 'cjs' });
  const module = { exports: {} };
  const resolve = name => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  };
  new Function('require', 'module', ...Object.keys(globals), code)(resolve, module, ...Object.values(globals));
  return module.exports;
}

test('optional H3 route gates both entry points, checks ownership and authenticates raw callbacks', async t => {
  const accessSecret = randomBytes(32).toString('hex');
  const token = jwt.sign({ userId: 7, type: 'access', sessionId: 'test-session', jti: 'fixture' }, accessSecret);
  const { default: handle } = loadModule(read('server/api/billing/sandbox/[action].ts'), {
    h3, '#imports': { useRuntimeConfig: () => ({ accessSecret }) },
    '../../../services/billing/subscription-state-machine': billing,
    '../../../utils/auth-session-token': tokens, '../../../utils/auth-session': sessions,
  });
  for (const key of ['NEKO_BILLING_SANDBOX_ENABLE', 'NEKO_BILLING_SANDBOX_WEBHOOK_SECRET']) {
    const saved = process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
    delete process.env[key];
  }
  const headers = { cookie: 'access_token=' + token, 'x-neko-billing-account': '7', 'sec-fetch-site': 'same-origin' };
  let opened = 0;
  let closed = 0;
  let revoked = false;
  async function call(action, requestHeaders = {}, raw) {
    const socket = new Socket();
    t.after(() => socket.destroy());
    const req = new IncomingMessage(socket);
    req.method = action === 'status' ? 'GET' : 'POST';
    req.url = '/api/billing/sandbox/' + action;
    req.headers = requestHeaders;
    req.rawBody = raw;
    const res = new ServerResponse(req);
    const event = h3.createEvent(req, res);
    event.context.params = { action };
    event.context.getOracleConnection = async () => {
      opened++;
      return {
        execute: async (_, binds) => ({ rows: !revoked && binds.userId === 7 ? [[1]] : [] }),
        close: async () => { closed++; },
      };
    };
    const body = await handle(event);
    assert.equal(res.getHeader('cache-control'), 'private, no-store');
    assert.ok(!JSON.stringify(body).includes(secret) && !JSON.stringify(body).includes(token));
    return { status: res.statusCode, body };
  }

  for (const action of ['status', 'start', 'webhook']) {
    assert.deepEqual(await call(action), { status: 501, body: { sandbox: false, code: 'BILLING_SANDBOX_DISABLED' } });
  }
  process.env.NEKO_BILLING_SANDBOX_ENABLE = 'true';
  assert.equal((await call('start', headers)).status, 501);
  assert.equal(opened, 0);
  process.env.NEKO_BILLING_SANDBOX_ENABLE = '1';
  process.env.NEKO_BILLING_SANDBOX_WEBHOOK_SECRET = secret;
  assert.equal((await call('status')).status, 401);
  assert.equal((await call('start', { ...headers, 'x-neko-billing-account': '8' })).status, 403);
  assert.equal((await call('start', { ...headers, 'sec-fetch-site': 'cross-site' })).status, 403);
  revoked = true;
  assert.equal((await call('status', headers)).status, 401);
  revoked = false;
  const created = await call('start', headers);
  assert.equal(created.body.order.status, 'pending_payment');
  const id = created.body.order.id;
  const [raw, timestamp, signature] = sign({ order_id: id, status: 'active', webhook_event_id: 'delivery_one' }, Date.now());
  const signed = { 'content-length': String(raw.length), 'x-neko-billing-timestamp': timestamp, 'x-neko-billing-signature': signature };
  assert.equal((await call('webhook', { ...signed, 'x-neko-billing-signature': 'private-token' }, raw)).status, 401);
  assert.equal((await call('webhook', { ...signed, 'content-length': '5000' }, raw)).status, 413);
  assert.deepEqual(await call('webhook', signed, raw), { status: 200, body: { duplicate: false } });
  assert.deepEqual(await call('webhook', signed, raw), { status: 200, body: { duplicate: true } });
  assert.equal((await call('status', headers)).body.invoices.length, 1);
  assert.equal((await call('cancel', headers)).status, 409);
  assert.equal((await call('cancel', { ...headers, 'x-neko-billing-order': id })).body.order.status, 'cancel_at_period_end');
  assert.equal(opened, closed);
  process.env.NEKO_BILLING_SANDBOX_ENABLE = '0';
  assert.equal((await call('status', headers)).status, 501);
});

test('both Vue pages compile, retain live usage and BYOK, and discard late account results and 501s', async () => {
  const pages = ['billing', 'pro'].map(name => {
    const source = read('app/pages/account/' + name + '.vue');
    assert.match(source, /<ProLiveUsageLedger/);
    assert.match(source, /\/account\/ai-provider/);
    const { descriptor, errors } = parse(source);
    assert.deepEqual(errors, []);
    compileScript(descriptor, { id: name, inlineTemplate: true });
    return descriptor;
  });
  const owner = {};
  const auth = queues.authQueueFor(owner);
  const store = vue.reactive({ preferences: { user: { id: 7 } } });
  const pending = [];
  let mount, unmount;
  const { useBillingSandbox } = loadModule(pages[0].script.content, {
    vue: { ...vue, onMounted(fn) { mount = fn; }, onBeforeUnmount(fn) { unmount = fn; } },
    '@/services/auth-request-queue': queues, '@/stores/user': { usePreferenceStore: () => store },
  }, {
    useNuxtApp: () => owner,
    fetch: (_, options) => new Promise(resolve => pending.push({ resolve, options })),
  });
  const scope = vue.effectScope();
  const vm = scope.run(useBillingSandbox);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const response = reference => ({ ok: true, status: 200, json: async () => ({
    sandbox: true, plans: { Free: 20, Pro: 60 }, quota: { plan: 'Pro' },
    invoices: [{ reference, issuedAt: initial, amount: 0 }],
  }) });
  try {
    mount();
    store.preferences.user.id = 8;
    assert.ok(pending[0].options.signal.aborted);
    assert.equal(pending[1].options.headers.get('x-neko-billing-account'), '8');
    pending[1].resolve(response('SB-00000008'));
    await tick();
    pending[0].resolve(response('SB-00000007'));
    await tick();
    assert.equal(vm.sandbox.value.invoices[0].reference, 'SB-00000008');
    auth.beginIdentityChange();
    assert.equal(vm.sandbox.value, null);
    pending[2].resolve({ status: 501, ok: false });
    await tick();
    assert.equal(vm.failed.value, false);
    assert.equal(vm.sandbox.value, null);
    store.preferences.user.id = 9;
    pending[3].resolve(response('unmasked-payment-token'));
    await tick();
    assert.equal(vm.sandbox.value, null);
    store.preferences.user.id = 10;
    unmount();
    assert.ok(pending[4].options.signal.aborted);
    pending[4].resolve(response('SB-00000010'));
    await tick();
    assert.equal(vm.sandbox.value, null);
  } finally {
    scope.stop();
  }
});
