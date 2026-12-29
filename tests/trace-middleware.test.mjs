import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createApp, createError, createEvent, defineEventHandler, toNodeListener } from 'h3';
import vectors from '../docs/observability/trace-vectors.json' with { type: 'json' };
import { parseTraceparent } from '../server/utils/trace-context.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { default as trace } from './server/middleware/00-trace-context';
      export { default as logging } from './server/plugins/03-log';
      export { default as errors } from './server/plugins/04-global-hooks';
      export { default as cors } from './server/middleware/00-cors';
      export { AiRunAudit } from './server/services/ai/run-audit';`,
    resolveDir: root,
  },
  bundle: true, write: false, platform: 'node', format: 'esm',
  define: { defineNitroPlugin: 'Object' }, alias: { '~': root },
  plugins: [{ name: 'isolate-v2', setup(builder) {
    builder.onResolve({ filter: /^h3$/ }, () => ({ path: import.meta.resolve('h3'), external: true }));
    builder.onResolve({ filter: /^~\/server\/utils\/v2$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
      contents: 'export function v2Throw() { throw Error("unexpected database access"); }',
    }));
  } }],
});
const subject = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function request(t, headers, method = 'POST') {
  const socket = new Socket();
  t.after(() => socket.destroy());
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = '/api/v2/ai/conversations?token=private-query';
  req.headers = { host: 'localhost', ...headers };
  return { req, res: new ServerResponse(req) };
}

function captureLogs(t) {
  const records = [];
  for (const level of ['info', 'warn', 'error']) {
    t.mock.method(console, level, (scope, fields) => records.push({ scope, fields }));
  }
  return records;
}

test('middleware applies shared v00 vectors once and returns only normalized identifiers', async t => {
  for (const vector of vectors) {
    const { req, res } = request(t, { traceparent: vector.traceparent ?? undefined, 'x-request-id': 'edge:req-1' });
    const event = createEvent(req, res);
    assert.equal(await subject.trace(event), undefined);
    const { traceparent, traceId, spanId, requestId } = event.context;
    assert.deepEqual(parseTraceparent(traceparent), { traceId, spanId, flags: vector.flags });
    if (vector.traceId) assert.equal(traceId, vector.traceId);
    else assert.notEqual(traceId, vector.traceparent?.split('-')[1]);
    assert.notEqual(spanId, vector.parentSpanId);
    assert.equal(requestId, 'edge:req-1');
    assert.equal(res.getHeader('traceparent'), traceparent);
    assert.equal(res.getHeader('x-request-id'), requestId);
    await subject.trace(event);
    assert.equal(event.context.traceparent, traceparent);
  }
});

test('duplicates, joined headers, invalid IDs and CRLF cannot become response metadata', async t => {
  const valid = vectors[0].traceparent;
  for (const [traceparent, id, duplicate] of [
    [valid, 'first', true], [valid + ', ' + valid, 'a,b'], [valid + '\r\nCookie: x', 'x\r\nInjected: y'],
    [undefined, undefined], [['bad'], ['not-single']],
  ]) {
    const { req, res } = request(t, { traceparent, 'x-request-id': id });
    if (duplicate) Object.defineProperty(req, 'headersDistinct', {
      value: { traceparent: [valid, valid], 'x-request-id': ['first', 'second'] },
    });
    const event = createEvent(req, res);
    await subject.trace(event);
    const parsed = parseTraceparent(res.getHeader('traceparent'));
    assert.ok(parsed && parsed.flags === '00');
    assert.notEqual(parsed.traceId, vectors[0].traceId);
    assert.match(res.getHeader('x-request-id'), uuid);
    assert.equal(res.hasHeader('injected'), false);
  }
});

test('standalone middleware binds audit IDs to the event even if mutable fields are overwritten', async t => {
  const records = captureLogs(t);
  const { req, res } = request(t, { traceparent: vectors[0].traceparent, 'x-request-id': 'safe-id' });
  const event = createEvent(req, res);
  await subject.trace(event);
  event.context.traceId = 'private-token';
  event.context.requestId = 'private-cookie';
  new subject.AiRunAudit(event, 'knowledge_answer', 1).finish('generated');
  const other = request(t, {});
  const untraced = createEvent(other.req, other.res);
  untraced.context.traceId = 'private-message';
  new subject.AiRunAudit(untraced, 'knowledge_answer', 1).finish('cancelled');
  assert.equal(records[0].fields.trace_id, vectors[0].traceId);
  assert.equal(records[0].fields.request_id, 'safe-id');
  assert.equal(records[1].fields.trace_id, undefined);
  assert.equal(records[1].fields.request_id, undefined);
  assert.doesNotMatch(JSON.stringify(records), /private-/);
});

test('request hook, middleware, AI audit and H3 errors share IDs across concurrent requests', async t => {
  const records = captureLogs(t);
  const hooks = {};
  const nitro = { hooks: { hook(name, handler) { hooks[name] = handler; } } };
  subject.logging(nitro);
  subject.errors(nitro);
  const app = createApp({
    onRequest(event) {
      hooks.request(event);
      event.context.initialParent = event.context.traceparent;
    },
    onError(error, event) { hooks.error(error, { event }); },
  });
  app.use(subject.cors);
  app.use(subject.trace);
  app.use(defineEventHandler(async event => {
    assert.equal(event.context.traceparent, event.context.initialParent);
    const audit = new subject.AiRunAudit(event, 'knowledge_answer', 1);
    await new Promise(resolve => setImmediate(resolve));
    if (event.context.requestId === 'edge:failure') {
      const error = createError({ statusCode: 503, message: 'private-error', data: { text: 'private-document' } });
      audit.fail(error);
      throw error;
    }
    audit.finish('generated');
    return { ok: true };
  }));
  const handle = toNodeListener(app);
  const requests = ['edge:ok', 'edge:failure', 'edge:preflight'].map((id, i) => {
    const { req, res } = request(t, {
      'x-request-id': id, ...(i === 0 && { traceparent: vectors[0].traceparent }),
      authorization: 'Bearer private-token', cookie: 'sid=private-cookie', 'x-api-key': 'private-key',
      'user-agent': 'private-agent', 'x-client-source': 'https://push.invalid/private-endpoint',
      referer: 'https://site.invalid/?message=private-message',
    }, i === 2 ? 'OPTIONS' : 'POST');
    req.push(JSON.stringify({ message: 'private-message', document: 'private-document' }));
    req.push(null);
    return { req, res, id };
  });
  await Promise.all(requests.map(({ req, res }) => handle(req, res)));
  const traces = new Set();
  for (const [i, { res, id }] of requests.entries()) {
    assert.equal(res.statusCode, [200, 503, 204][i]);
    const trace = parseTraceparent(res.getHeader('traceparent'));
    assert.ok(trace);
    assert.equal(res.getHeader('x-request-id'), id);
    if (i === 0) {
      assert.equal(trace.traceId, vectors[0].traceId);
      assert.notEqual(trace.spanId, vectors[0].parentSpanId);
    }
    traces.add(trace.traceId);
    const logs = records.filter(({ fields }) => fields.request_id === id);
    assert.deepEqual(logs.map(record => record.scope), [
      '[http:request]', ...(i === 2 ? [] : ['[ai]']), ...(i === 1 ? ['[http:error]'] : []), '[http:response]',
    ]);
    for (const { fields } of logs) assert.equal(fields.trace_id, trace.traceId);
    if (i !== 2) {
      assert.equal(logs[1].fields.event, 'ai.run');
      assert.equal(logs[1].fields.outcome, i === 1 ? 'failed' : 'generated');
    }
  }
  assert.equal(traces.size, 3);
  assert.doesNotMatch(JSON.stringify(records), /private-|Bearer|push\.invalid|cookie/i);
});
