import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  B22_SEARCH_QUERY_MAX_BYTES,
  classifyB22Error,
  isB22ChatDiscoveryEnabled,
  parseB22CallHistoryEnvelope,
  parseB22GlobalSearchEnvelope,
  parseB22ThreadEnvelope,
  validateB22CallHistoryQuery,
  validateB22GlobalSearchQuery,
  validateB22ThreadQuery
} from '../app/utils/b22-chat-discovery.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('B2.2 runtime flag defaults to false in nuxt.config.ts and helpers', () => {
  assert.equal(isB22ChatDiscoveryEnabled(undefined), false);
  assert.equal(isB22ChatDiscoveryEnabled({}), false);
  assert.equal(isB22ChatDiscoveryEnabled({ b22ChatDiscoveryEnabled: false }), false);
  assert.equal(isB22ChatDiscoveryEnabled({ b22ChatDiscoveryEnabled: true }), true);

  const configSource = fs.readFileSync(path.join(ROOT, 'nuxt.config.ts'), 'utf8');
  assert.match(configSource, /b22ChatDiscoveryEnabled:\s*false/);
});

test('validateB22GlobalSearchQuery enforces 400-byte q, filters, and all-or-none cursor triplet', () => {
  const valid = validateB22GlobalSearchQuery({
    q: '  hello  ',
    scope: 'channel',
    sender_id: 42,
    start_at: '2026-01-01T00:00:00Z',
    end_at: '2026-01-02T00:00:00Z',
    limit: 25,
    before_at: '2026-01-01T12:00:00.123456Z',
    before_kind: 'channel',
    before_id: 99
  });
  assert.equal(valid.q, 'hello');
  assert.equal(valid.scope, 'channel');
  assert.equal(valid.before_kind, 'channel');

  assert.throws(() => validateB22GlobalSearchQuery({ q: '   ' }), /B22_INVALID_SEARCH_QUERY/);
  const over400 = '中'.repeat(134); // 402 UTF-8 bytes
  assert.ok(Buffer.byteLength(over400, 'utf8') > B22_SEARCH_QUERY_MAX_BYTES);
  assert.throws(() => validateB22GlobalSearchQuery({ q: over400 }), /B22_INVALID_SEARCH_QUERY/);
  assert.throws(
    () => validateB22GlobalSearchQuery({ q: 'ok', before_at: '2026-01-01T12:00:00.123456Z' }),
    /B22_INCOMPLETE_SEARCH_CURSOR/
  );
  assert.throws(
    () =>
      validateB22GlobalSearchQuery({
        q: 'ok',
        before_at: '2026-01-01T12:00:00Z',
        before_kind: 'direct',
        before_id: 1
      }),
    /B22_INVALID_CURSOR/
  );
});

test('validateB22ThreadQuery and validateB22CallHistoryQuery validate cursors strictly', () => {
  const threadQuery = validateB22ThreadQuery(5, 10, {
    limit: 20,
    before_at: '2026-02-01T01:02:03.000001Z',
    before_id: 77
  });
  assert.equal(threadQuery.before_id, 77);
  assert.throws(
    () => validateB22ThreadQuery(0, 10, {}),
    /B22_INVALID_THREAD_TARGET/
  );
  assert.throws(
    () => validateB22ThreadQuery(5, 10, { before_id: 77 }),
    /B22_INCOMPLETE_THREAD_CURSOR/
  );

  const uuid = '123e4567-e89b-42d3-a456-426614174000';
  const callQuery = validateB22CallHistoryQuery({
    limit: 10,
    before_at: '2026-02-01T01:02:03.000001Z',
    before_call_id: uuid
  });
  assert.equal(callQuery.before_call_id, uuid);
  assert.throws(
    () =>
      validateB22CallHistoryQuery({
        before_at: '2026-02-01T01:02:03.000001Z',
        before_call_id: uuid.toUpperCase()
      }),
    /B22_INVALID_CURSOR/
  );
});

test('OpenAPI response envelope parsers enforce mutual exclusivity and additionalProperties', () => {
  const search = parseB22GlobalSearchEnvelope({
    code: 200,
    message: 'ok',
    data: [
      {
        kind: 'channel',
        message_id: 101,
        channel_id: 7,
        conversation_id: null,
        sender_id: 3,
        content: 'hello thread',
        created_at: '2026-02-01T01:02:03.000001Z'
      }
    ],
    meta: {
      has_next: true,
      next_before: {
        before_at: '2026-02-01T01:02:03.000001Z',
        before_kind: 'channel',
        before_id: 101
      }
    }
  });
  assert.equal(search.items.length, 1);
  assert.equal(search.meta.next_before?.before_id, 101);

  assert.throws(
    () =>
      parseB22GlobalSearchEnvelope({
        code: 200,
        message: 'ok',
        data: [
          {
            kind: 'channel',
            message_id: 101,
            channel_id: 7,
            conversation_id: 9,
            sender_id: 3,
            content: 'bad',
            created_at: '2026-02-01T01:02:03.000001Z'
          }
        ],
        meta: { has_next: false, next_before: null }
      }),
    /B22_INVALID_SEARCH_HIT/
  );

  const thread = parseB22ThreadEnvelope({
    code: 200,
    message: 'ok',
    data: {
      root: {
        message_id: 10,
        channel_id: 2,
        group_id: 1,
        message_type: 'text',
        content: 'root',
        author: { user_id: 1, username: 'alice' },
        created_at: '2026-02-01T01:02:03.000001Z'
      },
      replies: []
    },
    meta: { has_next: false, next_before: null }
  });
  assert.equal(thread.root.message_id, 10);

  const calls = parseB22CallHistoryEnvelope({
    code: 200,
    message: 'ok',
    data: [
      {
        call_id: '123e4567-e89b-42d3-a456-426614174000',
        conversation_id: 5,
        peer_id: 8,
        direction: 'outgoing',
        mode: 'video',
        outcome: 'completed',
        invited_at: '2026-02-01T01:02:03.000Z',
        answered_at: '2026-02-01T01:02:05.000Z',
        ended_at: '2026-02-01T01:05:00.000Z'
      }
    ],
    meta: { has_next: false, next_before: null }
  });
  assert.equal(calls.items[0]?.outcome, 'completed');
});

test('classifyB22Error detects 404/503 unavailable semantics cleanly', () => {
  assert.equal(classifyB22Error({ statusCode: 404 }), 'unavailable');
  assert.equal(classifyB22Error({ statusCode: 503 }), 'unavailable');
  assert.equal(classifyB22Error({ data: { code: 40401 } }), 'unavailable');
  assert.equal(classifyB22Error({ data: { code: 50301 } }), 'unavailable');
  assert.equal(classifyB22Error({ statusCode: 403 }), 'forbidden');
});

test('zh and en i18n catalogs have symmetric b22 keys', () => {
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/locales/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/locales/en.json'), 'utf8'));
  const flatten = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([key, val]) =>
      val && typeof val === 'object' ? flatten(val, `${prefix}${key}.`) : [`${prefix}${key}`]
    );
  assert.deepEqual(flatten(zh.b22).sort(), flatten(en.b22).sort());
});
