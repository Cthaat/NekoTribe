import assert from 'node:assert/strict';
import { test } from 'node:test';
import vectors from '../docs/observability/trace-vectors.json' with { type: 'json' };
import {
  createTraceContext, parseTraceparent, traceLogFields, traceResponseHeaders,
} from '../server/utils/trace-context.ts';

test('v00 shared vectors propagate valid traces and always allocate a child span', () => {
  const spans = new Set();
  for (const { traceparent, traceId, parentSpanId, flags } of vectors) {
    assert.deepEqual(parseTraceparent(traceparent), traceId ? { traceId, spanId: parentSpanId, flags } : null);
    const context = createTraceContext(traceparent, 'request.1:a-b_c');
    if (traceId) assert.equal(context.traceId, traceId);
    else assert.notEqual(context.traceId, traceparent?.split('-')[1]);
    assert.equal(context.parentSpanId, parentSpanId ?? undefined);
    assert.notEqual(context.spanId, parentSpanId);
    assert.ok(!spans.has(context.spanId));
    spans.add(context.spanId);
    assert.ok(Object.isFrozen(context));
    const headers = traceResponseHeaders(context);
    assert.deepEqual(headers, {
      traceparent: `00-${context.traceId}-${context.spanId}-${flags}`,
      'X-Request-Id': 'request.1:a-b_c',
    });
    assert.deepEqual(parseTraceparent(headers.traceparent), { traceId: context.traceId, spanId: context.spanId, flags });
  }
});

test('untrusted, repeated or malformed headers start independent traces', () => {
  const valid = vectors[0].traceparent;
  const ids = new Set();
  for (const value of [undefined, [valid], [valid, valid], 42, {}, valid + ',' + valid, valid + '\n',
    ' ' + valid, valid + '-00', valid.slice(1), valid.replace('-00f', '-00G'), valid.replace('-', '\0')]) {
    assert.equal(parseTraceparent(value), null);
    const context = createTraceContext(value);
    assert.match(context.traceId, /^(?!0+$)[0-9a-f]{32}$/);
    assert.ok(!ids.has(context.traceId));
    ids.add(context.traceId);
    assert.equal(context.flags, '00');
    assert.equal(context.parentSpanId, undefined);
  }
});

test('request id obeys the existing 1–64 character contract, independently of tracing', () => {
  const valid = 'z'.repeat(64);
  assert.equal(createTraceContext(null, valid).requestId, valid);
  for (const value of [null, undefined, '', '_a', valid + 'z', 'a\n', 'a\r\nCookie: x', 'a,b', ['a'], {}, '猫']) {
    const context = createTraceContext(vectors[0].traceparent, value);
    assert.equal(context.traceId, vectors[0].traceId);
    assert.match(context.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('logs project only identifiers and typed HTTP fields, even with spoofed or nested inputs', () => {
  const context = createTraceContext(vectors[0].traceparent, 'req-1');
  const ids = {
    trace_id: context.traceId, span_id: context.spanId, parent_span_id: context.parentSpanId, request_id: 'req-1',
  };
  const http = { method: 'POST', status: 503, duration_ms: 0.2 };
  assert.deepEqual(traceLogFields(context, {
    ...http, trace_id: 'spoof', request_id: 'spoof', authorization: 'Bearer secret', Cookie: 'session',
    token: 'token', apiKey: 'key', secret: 'secret', pushEndpoint: 'https://push.invalid',
    privateMessage: 'body', groupDocument: 'content', headers: { cookie: 'secret' },
    url: '/?token=secret', error: new Error('body'), get body() { throw Error('read body'); },
  }), { ...ids, ...http });
  assert.deepEqual(traceLogFields(context, { method: 'GET\nsecret', status: 600, duration_ms: Infinity }), ids);
  assert.deepEqual(traceLogFields(context, { method: {}, status: '404', duration_ms: -1 }), ids);
  assert.equal('parent_span_id' in traceLogFields(createTraceContext()), false);
});
