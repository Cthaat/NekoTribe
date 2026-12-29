import { defineEventHandler, setResponseHeader, type H3Event } from 'h3';
import { createTraceContext, traceResponseHeaders, type TraceContext } from '../utils/trace-context';

declare module 'h3' {
  interface H3EventContext {
    traceId?: string;
    spanId?: string;
    traceparent?: string;
    requestId?: string;
  }
}

// Nitro's request hook runs before middleware, including short-circuiting CORS.
// Key by event, not by a client ID or a context copied into a nested request.
const traces = new WeakMap<H3Event, TraceContext>();

export function getRequestTrace(event: H3Event): TraceContext | undefined {
  return traces.get(event);
}

function singleHeader(event: H3Event, name: 'traceparent' | 'x-request-id'): string | undefined {
  const { req } = event.node;
  const values = req.headersDistinct?.[name];
  if (values) return values.length === 1 ? values[0] : undefined;
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
}

export function ensureRequestTrace(event: H3Event): TraceContext {
  const existing = getRequestTrace(event);
  if (existing) return existing;

  const trace = createTraceContext(singleHeader(event, 'traceparent'), singleHeader(event, 'x-request-id'));
  const headers = traceResponseHeaders(trace);
  const { traceId, spanId, requestId } = trace;
  Object.assign(event.context, { traceId, spanId, requestId, traceparent: headers.traceparent });
  setResponseHeader(event, 'traceparent', headers.traceparent);
  setResponseHeader(event, 'X-Request-Id', headers['X-Request-Id']);
  traces.set(event, trace);
  return trace;
}

export default defineEventHandler(event => {
  ensureRequestTrace(event);
});
