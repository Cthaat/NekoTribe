import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  B31_MAX_THREAD_POSTS,
  appendB31Timeline,
  parseB31ListTimelineEnvelope,
  classifyB31Error,
  createdB31ThreadAnchor,
  matchesB31Thread,
  isB31ClientEnabled,
  isInB31QuietHours,
  isValidB31IanaTimeZone,
  parseB31ExportJobEnvelope,
  matchesB31ExportJob,
  parseB31NotificationPreferencesEnvelope,
  parseB31PostThreadEnvelope,
  parseB31UserListsEnvelope,
  validateB31CreateExport,
  validateB31CreateList,
  validateB31CreatePostThread,
  validateB31PushEndpoint,
  validateB31PushKeys
} from '../app/utils/b31-client.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('B3.1 is enabled by Nuxt config and disabled by the helper without configuration', () => {
  assert.equal(isB31ClientEnabled(undefined), false);
  assert.equal(isB31ClientEnabled({}), false);
  assert.equal(isB31ClientEnabled({ b31ClientEnabled: false }), false);
  assert.equal(isB31ClientEnabled({ b31ClientEnabled: true }), true);

  const configSource = fs.readFileSync(path.join(ROOT, 'nuxt.config.ts'), 'utf8');
  assert.match(configSource, /b31ClientEnabled:\s*true/);
});

test('validateB31PushEndpoint enforces HTTPS SSRF policy strictly', () => {
  const valid = validateB31PushEndpoint('https://push.nekotribe.example/sub/abc#frag');
  assert.equal(valid, 'https://push.nekotribe.example/sub/abc');
  assert.equal(
    validateB31PushEndpoint('https://updates.push.services.mozilla.com:443/wpush/v2/abc'),
    'https://updates.push.services.mozilla.com/wpush/v2/abc'
  );

  for (const bad of [
    'http://push.example.com/sub',
    'https://localhost/sub',
    'https://app.local/sub',
    'https://api.internal/sub',
    'https://127.0.0.1/sub',
    'https://[::1]/sub',
    'https://push.example.com:8080/sub',
    'https://user:pass@push.example.com/sub',
    'https://push.example.com/sub\\bad',
    'javascript:alert(1)'
  ]) {
    assert.throws(() => validateB31PushEndpoint(bad), /B31_INVALID_PUSH_ENDPOINT/);
  }
});

test('validateB31PushKeys enforces strict unpadded Base64URL sizes and 0x04 P-256 prefix', () => {
  const validPub = Buffer.alloc(65, 7);
  validPub[0] = 0x04;
  const p256dh = validPub.toString('base64url');
  const auth = Buffer.alloc(16, 9).toString('base64url');

  assert.equal(p256dh.length, 87);
  assert.equal(auth.length, 22);
  assert.deepEqual(validateB31PushKeys({ p256dh, auth }), { p256dh, auth });

  const badPrefix = Buffer.alloc(65, 7);
  badPrefix[0] = 0x02;
  assert.throws(
    () => validateB31PushKeys({ p256dh: badPrefix.toString('base64url'), auth }),
    /B31_INVALID_PUSH_P256DH/
  );
  assert.throws(
    () => validateB31PushKeys({ p256dh, auth: 'short' }),
    /B31_INVALID_PUSH_AUTH/
  );
});

test('isInB31QuietHours handles overnight, same-day, 24h, disabled, and IANA timezones', () => {
  assert.equal(isValidB31IanaTimeZone('Asia/Shanghai'), true);
  assert.equal(isValidB31IanaTimeZone('Mars/Olympus'), false);

  assert.equal(
    isInB31QuietHours('2026-02-01T15:00:00Z', {
      quietHoursEnabled: false,
      quietStart: '22:00',
      quietEnd: '07:00',
      timezone: 'UTC'
    }),
    false
  );
  assert.equal(
    isInB31QuietHours('2026-02-01T23:30:00Z', {
      quietHoursEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      timezone: 'UTC'
    }),
    true
  );
  // 15:30 UTC == 23:30 Asia/Shanghai
  assert.equal(
    isInB31QuietHours('2026-02-01T15:30:00Z', {
      quietHoursEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      timezone: 'Asia/Shanghai'
    }),
    true
  );
  assert.equal(
    isInB31QuietHours('2026-02-01T12:00:00Z', {
      quietHoursEnabled: true,
      quietStart: '09:00',
      quietEnd: '09:00',
      timezone: 'UTC'
    }),
    true
  );
});

test('Thread, custom list, export validators and parsers match contract limits', () => {
  const threadReq = validateB31CreatePostThread({
    items: ['First post', 'Second post'],
    visibility: 'followers'
  });
  assert.equal(threadReq.items.length, 2);
  assert.throws(() => validateB31CreatePostThread({ items: [] }), /B31_INVALID_THREAD_ITEMS/);
  assert.throws(
    () => validateB31CreatePostThread({ items: Array(B31_MAX_THREAD_POSTS + 1).fill('ok') }),
    /B31_INVALID_THREAD_ITEMS/
  );

  const listReq = validateB31CreateList({ name: '  Designers  ', visibility: 'public' });
  assert.equal(listReq.name, 'Designers');
  assert.throws(() => validateB31CreateList({ name: 'a'.repeat(65) }), /B31_INVALID_LIST_NAME/);
  assert.throws(
    () => validateB31CreateList({ name: 'ok', description: 'b'.repeat(257) }),
    /B31_INVALID_LIST_DESC/
  );

  assert.deepEqual(validateB31CreateExport('zip'), { format: 'zip' });
  assert.throws(() => validateB31CreateExport('csv'), /B31_INVALID_EXPORT_FORMAT/);

  const prefs = parseB31NotificationPreferencesEnvelope({
    code: 200,
    message: 'ok',
    data: {
      userId: 1,
      mentions: true,
      replies: true,
      likes: false,
      follows: true,
      directMessages: true,
      groupEvents: true,
      pushEnabled: true,
      quietHoursEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      timezone: 'UTC',
      updatedAt: '2026-02-01T00:00:00Z'
    }
  });
  assert.equal(prefs.quietHoursEnabled, true);

  const threadRes = parseB31PostThreadEnvelope({
    code: 200,
    message: 'ok',
    data: {
      threadId: 9,
      posts: [
        {
          id: 100,
          authorId: 1,
          threadId: 9,
          threadPosition: 1,
          content: 'hello',
          visibility: 'public',
          createdAt: '2026-02-01T00:00:00Z'
        }
      ]
    }
  });
  assert.equal(threadRes.posts[0]?.threadPosition, 1);

  const listsRes = parseB31UserListsEnvelope({
    code: 200,
    message: 'ok',
    data: [
      {
        id: 2,
        ownerId: 1,
        name: 'Core',
        description: '',
        visibility: 'private',
        memberCount: 3,
        createdAt: '2026-02-01T00:00:00Z',
        updatedAt: '2026-02-01T00:00:00Z'
      }
    ]
  });
  assert.equal(listsRes[0]?.memberCount, 3);

  const jobRes = parseB31ExportJobEnvelope({
    code: 200,
    message: 'ok',
    data: {
      id: 'exp-1',
      userId: 1,
      format: 'zip',
      status: 'ready',
      createdAt: '2026-02-01T00:00:00Z',
      expiresAt: '2026-02-02T00:00:00Z',
      artifactBytes: 512
    }
  });
  assert.equal(jobRes.status, 'ready');
  assert.equal(jobRes.errorCode, null);
  assert.equal(jobRes.failedAt, null);
  const failed = { ...jobRes, status: 'failed', artifactBytes: null, errorCode: 'EXPORT_FAILED', failedAt: jobRes.createdAt };
  assert.deepEqual(parseB31ExportJobEnvelope({ data: failed }), failed);
  const unsafe = { ...failed, errorCode: 'ORA-00900', failedAt: '2026-02-30T12:13:00Z', stack: 'private' };
  assert.deepEqual(parseB31ExportJobEnvelope({ data: unsafe }), { ...failed, errorCode: null, failedAt: null });
  assert.deepEqual(parseB31ExportJobEnvelope({ data: { ...jobRes, errorCode: failed.errorCode, failedAt: failed.failedAt } }), jobRes);
  assert.throws(() => parseB31ExportJobEnvelope({ data: { ...failed, artifactBytes: 5 } }), /INVALID_EXPORT_JOB/);
  const pending = parseB31ExportJobEnvelope({data: {...jobRes, id: 'q1-abc', status: 'pending', artifactBytes: null}});
  assert.equal(matchesB31ExportJob(pending, {...jobRes, id: pending.id}), true);
  for (const change of [{id:'other'}, {userId:2}, {format:'json'}]) {
    assert.equal(matchesB31ExportJob(pending, {...pending, ...change}), false);
  }
  for (const bad of [{id:'latest'}, {id:'../job'}, {userId:0}, {artifactBytes:null}, {status:'pending'}]) {
    assert.throws(() => parseB31ExportJobEnvelope({data:{...jobRes, ...bad}}), /INVALID_EXPORT_JOB/);
  }
});

test('Thread reads use a created member, reject collisions and allow gaps after deletion', () => {
  const first = { id: 101, threadId: 7, authorId: 8, threadPosition: 1 };
  const next = { ...first, id: 105, threadPosition: 2 };
  const created = { threadId: 7, posts: [first, next] };
  const anchor = createdB31ThreadAnchor(created);
  assert.deepEqual(anchor, { id: 101, threadId: 7, authorId: 8 });
  assert.ok(matchesB31Thread(created, anchor));
  assert.ok(matchesB31Thread({ threadId: 7, posts: [next] }, next));
  for (const posts of [
    [], [next], [first, first], [next, first], [{ ...first, id: 0 }],
    [{ ...first, authorId: 2 }], [first, { ...next, threadId: 6 }]
  ]) {
    assert.equal(matchesB31Thread({ threadId: 7, posts }, anchor), false);
  }
  assert.equal(matchesB31Thread({ ...created, threadId: 8 }, anchor), false);
  assert.throws(() => createdB31ThreadAnchor({ threadId: 7, posts: [next] }));
  assert.throws(() => createdB31ThreadAnchor({ threadId: 7, posts: [] }));
});

test('Ordinary post detail never looks up same-numbered independent threads', () => {
  for (const source of [
    'app/pages/tweet/[id].vue',
    'app/components/tweet/TweetDetailBody.vue',
    'app/composables/useTweetDiscussion.ts'
  ]) {
    const page = fs.readFileSync(path.join(ROOT, source), 'utf8');
    assert.doesNotMatch(page, /B31PostThreadDialog|v2B31GetPostThread/, source);
  }
});

test('classifyB31Error distinguishes 404/503 unavailable, 409 conflict, and 410 expired', () => {
  assert.equal(classifyB31Error({ statusCode: 404 }), 'unavailable');
  assert.equal(classifyB31Error({ statusCode: 503 }), 'unavailable');
  assert.equal(classifyB31Error({ data: { code: 40901 } }), 'conflict');
  assert.equal(classifyB31Error({ statusCode: 410 }), 'expired');
  assert.equal(classifyB31Error({ data: { code: 41001 } }), 'expired');
  assert.equal(classifyB31Error({ data: { code: 42201 } }), 'validation');
});

test('zh and en i18n catalogs have symmetric b31 keys', () => {
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/locales/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/locales/en.json'), 'utf8'));
  const flatten = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([key, val]) =>
      val && typeof val === 'object' ? flatten(val, `${prefix}${key}.`) : [`${prefix}${key}`]
    );
  assert.deepEqual(flatten(zh.b31).sort(), flatten(en.b31).sort());
});

test('timeline sources survive equal IDs, overlap and legacy fallback', () => {
  const post = {
    id: 3, authorId: 8, threadId: 3, threadPosition: 1, content: 'hello',
    visibility: 'public', createdAt: '2026-02-01T00:00:00Z', source: 'post'
  };
  const thread = { ...post, source: 'thread', threadId: 7 };
  const parse = (items, nextCursor = null, cursor) =>
    parseB31ListTimelineEnvelope({ data: { items, nextCursor } }, 7, cursor);
  const { items } = parse([thread, post]);
  assert.deepEqual(items.map(item => item.source), ['thread', 'post']);
  assert.deepEqual(appendB31Timeline([items[0]], items), items);
  assert.equal(parseB31ListTimelineEnvelope({ data: [thread] }, 7).items[0].source, 'unknown');
  assert.equal(parse([{ ...post, visibility: 'mentioned' }]).items[0].visibility, 'mentioned');
  assert.throws(() => parse([{ ...thread, visibility: 'mentioned' }]));
  assert.throws(() => parse([post, post]));
  assert.throws(() => parse([{ ...thread, source: undefined }]));
  const boundary = 'v1.7.2026122801020312345678910000000000000000042';
  const full = Array.from({ length: 50 }, (_, index) => ({ ...post, id: 91 - index }));
  assert.equal(parse(full, boundary).nextCursor, boundary);
  assert.throws(() => parse(full, boundary, boundary));
  assert.throws(() => parse(full, boundary.replace('v1.7.', 'v1.8.')));
  assert.throws(() => parse([post], boundary));
  assert.throws(() => parseB31ListTimelineEnvelope({ data: [post] }, 7, boundary));
});
