import { randomBytes, randomUUID } from 'node:crypto';
import contract from '../../specifications/requirements/observability.json' with { type: 'json' };

const requestIdPattern = new RegExp(contract.requestIdPattern);
const versionZero = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const allZero = /^0+$/;

interface TraceParent {
  readonly traceId: string;
  readonly spanId: string;
  readonly flags: string;
}

export interface TraceContext extends TraceParent {
  readonly parentSpanId?: string;
  readonly requestId: string;
}

export function parseTraceparent(value: unknown): TraceParent | null {
  if (typeof value !== 'string' || value.length !== 55) return null;
  const match = versionZero.exec(value);
  if (!match) return null;
  const [, traceId, spanId, flags] = match;
  if (!traceId || !spanId || !flags || allZero.test(traceId) || allZero.test(spanId)) return null;
  return { traceId, spanId, flags };
}

function newId(bytes: 8 | 16, previous?: string): string {
  let id: string;
  do {
    id = randomBytes(bytes).toString('hex');
  } while (allZero.test(id) || id === previous);
  return id;
}

// Adapters pass single header values, preserving duplicates as arrays for rejection.
export function createTraceContext(traceparent?: unknown, requestId?: unknown): TraceContext {
  const parent = parseTraceparent(traceparent);
  return Object.freeze({
    traceId: parent?.traceId ?? newId(16),
    spanId: newId(8, parent?.spanId),
    ...(parent && { parentSpanId: parent.spanId }),
    flags: parent?.flags ?? '00',
    requestId: typeof requestId === 'string' && requestIdPattern.exec(requestId)?.[0] === requestId
      ? requestId : randomUUID(),
  });
}

export function traceResponseHeaders(context: TraceContext): Record<'traceparent' | 'X-Request-Id', string> {
  return {
    traceparent: `00-${context.traceId}-${context.spanId}-${context.flags}`,
    'X-Request-Id': context.requestId,
  };
}

// Allowlist only. Never spread request data, tokens, cookies, keys, push endpoints,
// message/document bodies, URLs, errors or nested metadata into the log.
export function traceLogFields(context: TraceContext, fields: Readonly<Record<string, unknown>> = {}) {
  const { method, status, duration_ms: duration } = fields;
  return {
    trace_id: context.traceId,
    span_id: context.spanId,
    ...(context.parentSpanId && { parent_span_id: context.parentSpanId }),
    request_id: context.requestId,
    ...(typeof method === 'string' && contract.httpMethods.includes(method) && { method }),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 && { status }),
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 && { duration_ms: duration }),
  };
}
