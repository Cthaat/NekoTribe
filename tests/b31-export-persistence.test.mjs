import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Exercise the actual handler, job transactions and encoders with a controllable
// snapshot and database boundary. Each request owns its connection fixture.
const stubs = new Map([
  ['oracledb', 'export default { OUT_FORMAT_OBJECT: 4002 };'],
  ['~/server/database/readiness', 'export const requireFeatureSchema = db => db.ready();'],
  ['../../utils/b31-draft', 'export const b31HandlerGate = () => {};'],
  ['../../services/v2/account-resources', `
    export const readAccountExportSnapshot = (event, id) => event.snapshot(id);
  `]
]);
const v2 = `
  export const v2Auth = event => event.auth;
  export const v2Body = event => event.body;
  export const v2WithConnection = (event, fn) => fn(event.db);
  export const v2Ok = data => ({ data });
  export const v2Number = Number, v2String = String, v2Boolean = Boolean;
  export const v2DateString = value => new Date(value).toISOString();
  export const v2One = (db, sql, binds) => db.one(sql, binds);
  export const v2Execute = (db, ...args) => db.write(...args);
  export const v2Rows = (db, sql, binds) => db.rows(sql, binds);
`;
stubs.set('../../utils/v2', v2);
stubs.set('~/server/utils/v2', v2);
const built = await build({
  stdin: {
    contents: `
      export { default as create } from './server/handlers/b31/account-exports.post.ts';
      export {
        b31GetAccountExportStatus as status, b31DownloadAccountExport as download,
        b31ListTimeline, parseTimelineQuery, b31ListOwnedLists, b31CreateList, b31CreatePostThread, b31GetPostThread,
        b31GetNotificationPreferences, b31ListPushSubscriptions, b31UpsertPushSubscription, b31DeletePushSubscription
      } from './server/services/b31/oracle-store.ts';
    `,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  plugins: [{
    name: 'export-boundary',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path }) =>
        stubs.has(path) ? { path, namespace: 'stub' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({ contents: stubs.get(path) }));
    }
  }]
});
const api = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
const code = expected => error => error?.data?.code === expected;
const snapshot = {
  posts: [{ post_id: 35, content: '本人帖子', created_at: '2026-01-02' }],
  bookmarks: [{ post_id: 88, created_at: '2026-01-03' }]
};

function fixture(format = 'json') {
  const db = {
    commits: 0, rollbacks: 0, row: null, utc: '2024-02-29T23:59:59.123Z',
    ready() {},
    commit() { this.commits++; },
    rollback() { this.rollbacks++; },
    write(sql, binds, autoCommit) {
      assert.equal(autoCommit, false);
      if (sql.includes('UPDATE n_account_export_jobs') && binds.job_id) {
        assert.match(sql, /job_id = :job_id AND user_id = :user_id/);
        assert.match(sql, /artifact_bytes = NULL, payload_base64 = NULL/);
        assert.match(sql, /expires_at <= SYS_EXTRACT_UTC/);
        if (this.row.USER_ID !== binds.user_id || this.row.JOB_ID !== binds.job_id) return 0;
        Object.assign(this.row, { STATUS: 'expired', ARTIFACT_BYTES: null, PAYLOAD_BASE64: null });
        return 1;
      }
      if (!sql.includes('INSERT INTO')) return 0;
      assert.match(sql, /TO_TIMESTAMP\(:created_at/);
      assert.match(sql, /TO_TIMESTAMP\(:expires_at/);
      this.row = { STATUS: 'ready' };
      for (const [key, value] of Object.entries(binds)) this.row[key.toUpperCase()] = value;
      return 1;
    },
    one(sql, binds) {
      if (sql.includes('FOR UPDATE')) return { USER_ID: binds.user_id };
      if (sql.includes('AS export_utc')) return { EXPORT_UTC: this.utc };
      if (sql.includes('ORDER BY CASE WHEN status')) {
        assert.match(sql, /user_id = :user_id/);
        assert.match(sql, /status IN \('pending','running','ready','failed'\)/);
        assert.match(sql, /CASE WHEN status IN \('pending','running'\) THEN 0 ELSE 1 END, created_at DESC, job_id DESC/);
        assert.match(sql, /expires_at > SYS_EXTRACT_UTC/);
        return this.row?.USER_ID === binds.user_id && this.row.EXPIRES_AT > this.utc &&
          this.row.STATUS !== 'expired' ? { JOB_ID: this.row.JOB_ID } : null;
      }
      if (!binds.job_id) {
        assert.match(sql, /AND status IN \('pending','running'\)\s*$/);
        return ['pending', 'running'].includes(this.row?.STATUS) ? this.row : null;
      }
      assert.match(sql, /last_error_code, TO_CHAR\(failed_at, .* AS failed_at/);
      if (this.row?.USER_ID !== binds.user_id || this.row.JOB_ID !== binds.job_id) return null;
      assert.match(sql, /expires_at <= SYS_EXTRACT_UTC\(SYSTIMESTAMP\)/);
      return { ...this.row, IS_EXPIRED: Number(this.row.STATUS === 'expired' || this.row.EXPIRES_AT <= this.utc) };
    },
    execute(sql, binds) { return { rows: [this.one(sql, binds)].filter(Boolean) }; }
  };
  return {
    auth: { userId: 7 }, body: { format, userId: 99 }, db,
    snapshot(id) { assert.equal(id, 7); return snapshot; }
  };
}

test('failed is recoverable for the owner, private, undownloadable and immediately retryable', async () => {
  const event = fixture();
  const { data } = await api.create(event);
  const failed = { ...data, status: 'failed', errorCode: 'EXPORT_FAILED', failedAt: event.db.utc, artifactBytes: null };
  Object.assign(event.db.row, { STATUS: 'failed', LAST_ERROR_CODE: failed.errorCode, FAILED_AT: failed.failedAt });
  assert.deepEqual(await api.status(event, 7, data.id), failed);
  assert.deepEqual(await api.status(event, 7, 'latest'), failed);
  await assert.rejects(api.status(event, 8, data.id), code(40401));
  await assert.rejects(api.download(event, 7, data.id), code(40901));
  await assert.rejects(api.download(event, 8, data.id), code(40401));
  Object.assign(event.db.row, { LAST_ERROR_CODE: 'ORA-00054 SELECT secret', FAILED_AT: 'internal stack trace' });
  assert.deepEqual(await api.status(event, 7, 'latest'), { ...failed, errorCode: null, failedAt: null });
  const retry = (await api.create(event)).data;
  assert.notEqual(retry.id, data.id);
  assert.equal(retry.errorCode, null);
  assert.equal(retry.failedAt, null);
});

test('expiry supersedes failure and clears public failure details', async () => {
  const event = fixture();
  const { data } = await api.create(event);
  Object.assign(event.db.row, { STATUS: 'failed', LAST_ERROR_CODE: 'EXPORT_FAILED', FAILED_AT: event.db.utc });
  event.db.utc = data.expiresAt;
  await assert.rejects(api.status(event, 7, 'latest'), code(40401));
  await assert.rejects(api.download(event, 7, data.id), code(41001));
  assert.deepEqual(await api.status(event, 7, data.id), { ...data, status: 'expired', artifactBytes: null });
});

test('invalid formats and snapshot failures never start an export transaction', async () => {
  const event = fixture('csv');
  const failure = new Error('snapshot unavailable');
  event.snapshot = () => Promise.reject(failure);
  await assert.rejects(api.create(event), code(42201));
  event.body.format = 'json';
  await assert.rejects(api.create(event), error => error === failure);
  event.snapshot = () => ({ posts: [] });
  await assert.rejects(api.create(event), code(50301));
  assert.equal(event.db.row, null);
  assert.equal(event.db.commits, 0);
});

test('queue mode commits only pending metadata and latest resolves the authenticated job', async t => {
  const previous = process.env.NEKO_B31_EXPORT_QUEUE;
  process.env.NEKO_B31_EXPORT_QUEUE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.NEKO_B31_EXPORT_QUEUE;
    else process.env.NEKO_B31_EXPORT_QUEUE = previous;
  });
  const event = fixture('zip');
  event.snapshot = () => assert.fail('snapshot belongs to the worker');
  await assert.rejects(api.status(event, 7, 'latest'), code(40401));
  const { data } = await api.create(event);
  assert.match(data.id, /^q1-[a-f0-9]{32}$/);
  assert.equal(data.status, 'pending');
  assert.equal(event.db.commits, 1);
  assert.equal(event.db.row.PAYLOAD_BASE64, null);
  assert.equal(data.artifactBytes, null);
  assert.deepEqual(await api.status(event, 7, 'latest'), data);
  await assert.rejects(api.status(event, 99, 'latest'), code(40401));
  await assert.rejects(api.download(event, 7, data.id), code(40901));
  await assert.rejects(api.download(event, 7, 'latest'), code(40401));
  await assert.rejects(api.create(event), code(40901));
  assert.equal(event.db.commits, 1);
  Object.assign(event.db.row, { STATUS: 'failed', LAST_ERROR_CODE: 'EXPORT_FAILED', FAILED_AT: event.db.utc });
  assert.equal((await api.status(event, 7, 'latest')).status, 'failed');
  const retry = (await api.create(event)).data;
  assert.equal(retry.status, 'pending');
  assert.notEqual(retry.id, data.id);
  assert.deepEqual(await api.status(event, 7, 'latest'), retry);
  event.db.utc = data.expiresAt;
  await assert.rejects(api.status(event, 7, 'latest'), code(40401));
  const failed = fixture();
  failed.db.commit = () => { throw Error('failed commit'); };
  await assert.rejects(api.create(failed), code(50301));
  assert.equal(failed.db.rollbacks, 1);
});

test('a verified empty account still exports successfully', async () => {
  const event = fixture();
  event.snapshot = () => ({ posts: [], bookmarks: [] });
  const { data } = await api.create(event);
  const file = await api.download(event, 7, data.id);
  const parsed = JSON.parse(file.payload.toString());
  assert.deepEqual(parsed.posts, []);
  assert.deepEqual(parsed.bookmarks, []);
  assert.equal(event.db.commits, 1);
});

test('the authenticated owner can reopen the committed snapshot in all formats', async () => {
  for (const format of ['json', 'markdown', 'zip']) {
    const event = fixture(format);
    const { data } = await api.create(event);
    assert.equal(event.db.commits, 1);
    assert.equal(data.status, 'ready');
    assert.equal(data.userId, 7);
    await assert.rejects(api.status(event, 99, data.id), code(40401));
    await assert.rejects(api.download(event, 99, data.id), code(40401));
    const { payload } = await api.download(event, 7, data.id);
    assert.equal(payload.length, data.artifactBytes);
    if (format === 'json') {
      const parsed = JSON.parse(payload.toString());
      assert.deepEqual(parsed.posts, snapshot.posts);
      assert.deepEqual(parsed.bookmarks, snapshot.bookmarks);
    } else if (format === 'markdown') {
      assert.match(payload.toString(), /本人帖子/);
      assert.match(payload.toString(), /Post 88/);
    } else {
      assert.ok(payload.includes(Buffer.from('posts.json')));
      assert.ok(payload.includes(Buffer.from('bookmarks.json')));
    }
  }
});

test('an unavailable store cannot create or serve process-local jobs', async () => {
  const event = fixture();
  event.db.ready = () => { throw Error('unavailable'); };
  await assert.rejects(api.create(event), code(50301));
  await assert.rejects(api.status(event, 7, 'missing'), code(50301));
  await assert.rejects(api.download(event, 7, 'missing'), code(50301));
});

test('missing writes, failed readback and failed commit roll back instead of reporting ready', async () => {
  for (const override of [
    { write: () => 0 },
    { one: sql => sql.includes('FOR UPDATE') ? { USER_ID: 7 } :
      sql.includes('AS export_utc') ? { EXPORT_UTC: '2024-02-29T23:59:59.123Z' } : null },
    { commit: () => { throw Error('commit failed'); } }
  ]) {
    const event = fixture();
    Object.assign(event.db, override);
    await assert.rejects(api.create(event), code(50301));
    assert.equal(event.db.rollbacks, 1);
    assert.equal(event.db.commits, 0);
  }
});

test('a corrupt ready payload is not returned as a successful download', async () => {
  const event = fixture();
  const { data } = await api.create(event);
  event.db.row.PAYLOAD_BASE64 = 'YQ==';
  await assert.rejects(api.download(event, 7, data.id), code(50301));
});

test('social and notification reads and writes cannot fall back to process-local storage', async () => {
  const event = fixture();
  event.db.ready = () => { throw Error('schema missing'); };
  for (const request of [
    () => api.b31ListOwnedLists(event, 7),
    () => api.b31CreateList(event, 7, { name: 'offline', visibility: 'private' }),
    () => api.b31CreatePostThread(event, 7, ['offline']),
    () => api.b31GetPostThread(event, 5, 7),
    () => api.b31GetNotificationPreferences(event, 7),
    () => api.b31ListPushSubscriptions(event, 7)
  ]) {
    await assert.rejects(request(), code(50301));
  }
});

test('database UTC controls the manifest, 24h boundary and owner-only cleanup', async () => {
  for (const first of ['status', 'download']) {
    const event = fixture();
    const { data } = await api.create(event);
    assert.equal(data.createdAt, event.db.utc);
    assert.equal(data.expiresAt, '2024-03-01T23:59:59.123Z');
    event.db.utc = '2024-03-01T23:59:59.122Z';
    const { payload } = await api.download(event, 7, data.id);
    assert.equal(JSON.parse(payload.toString()).manifest.exportedAt, data.createdAt);
    event.db.utc = data.expiresAt;
    await assert.rejects(api[first](event, 8, data.id), code(40401));
    assert.equal(event.db.commits, 1);
    if (first === 'download') await assert.rejects(api.download(event, 7, data.id), code(41001));
    else assert.equal((await api.status(event, 7, data.id)).status, 'expired');
    assert.equal(event.db.commits, 2);
    assert.equal(event.db.row.ARTIFACT_BYTES, null);
    assert.equal(event.db.row.PAYLOAD_BASE64, null);
    await assert.rejects(api.download(event, 7, data.id), code(41001));
  }
});

test('already expired jobs are cleaned and a missing write or commit fails closed', async () => {
  for (const op of ['status', 'download']) {
    for (const failure of ['none', 'no row', 'commit']) {
      const event = fixture();
      const { data } = await api.create(event);
      event.db.row.STATUS = 'expired';
      if (failure === 'no row') event.db.write = () => 0;
      if (failure === 'commit') event.db.commit = () => { throw Error('commit failed'); };
      if (failure !== 'none') {
        await assert.rejects(api[op](event, 7, data.id), code(50301));
        assert.equal(event.db.rollbacks, 1);
      } else {
        if (op === 'download') await assert.rejects(api.download(event, 7, data.id), code(41001));
        else assert.equal((await api.status(event, 7, data.id)).artifactBytes, null);
        assert.equal(event.db.row.PAYLOAD_BASE64, null);
      }
    }
  }
  const bad = fixture();
  bad.db.utc = null;
  await assert.rejects(api.create(bad), code(50301));
  assert.equal(bad.db.row, null);
});

test('a failed expiry write cannot report completed cleanup', async () => {
  const event = fixture();
  const { data } = await api.create(event);
  event.db.utc = event.db.row.EXPIRES_AT;
  event.db.write = () => { throw Error('storage unavailable'); };
  await assert.rejects(api.download(event, 7, data.id), code(50301));
});

test('list pages use the last delivered cursor, recheck privacy and distinguish equal IDs', async () => {
  const event = fixture();
  const rows = Array.from({ length: 51 }, (_, index) => {
    const id = index === 50 ? 42 : 91 - index;
    const source = index === 50 ? 'post' : 'thread';
    return {
      POST_ID: id, AUTHOR_ID: 19, THREAD_ID: 7, THREAD_POSITION: 1,
      CONTENT: source, POST_SOURCE: source, VISIBILITY: 'public', CREATED_AT: new Date(0),
      SORT_KEY: '20261228010203123456789' + (source === 'thread' ? '1' : '0') + String(id).padStart(19, '0')
    };
  });
  event.db.one = () => ({ OWNER_ID: 17, LIST_ID: 7, VISIBILITY: 'public', CREATED_AT: new Date(0), UPDATED_AT: new Date(0) });
  event.db.execute = (sql, binds) => {
    assert.match(sql, /fn_can_view_post/);
    assert.match(sql, /u.is_active = 1 AND u.status = 'active'/);
    assert.match(sql, /n_user_blocks/);
    assert.match(sql, /ORDER BY sort_key DESC FETCH FIRST 51 ROWS ONLY/);
    assert.equal(binds.viewer_id, 9);
    return { rows: rows.filter(row => row.SORT_KEY < binds.before_key) };
  };
  const legacy = await api.b31ListTimeline(event, 7, 9);
  assert.equal(legacy.length, 50);
  const first = await api.b31ListTimeline(event, 7, 9, { pageMode: 'cursor' });
  assert.equal(first.items[49].id, 42);
  assert.equal(first.items[49].source, 'thread');
  assert.equal(first.nextCursor, 'v1.7.' + rows[49].SORT_KEY);
  const query = { pageMode: 'cursor', cursor: first.nextCursor };
  const second = await api.b31ListTimeline(event, 7, 9, query);
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].id, 42);
  assert.equal(second.items[0].source, 'post');
  assert.equal(second.nextCursor, null);
  rows.pop();
  assert.equal((await api.b31ListTimeline(event, 7, 9, { pageMode: 'cursor' })).nextCursor, null);
  for (const invalid of [
    { cursor: first.nextCursor }, { pageMode: 'offset' }, { ...query, cursor: '' },
    { ...query, cursor: [first.nextCursor] }, { ...query, pageMode: ['cursor'] },
    { ...query, cursor: first.nextCursor.replace('v1.7.', 'v1.8.') }
  ]) assert.throws(() => api.parseTimelineQuery(7, invalid), code(42201));
  event.db.one = () => ({ OWNER_ID: 17, VISIBILITY: 'private', CREATED_AT: new Date(0), UPDATED_AT: new Date(0) });
  await assert.rejects(api.b31ListTimeline(event, 7, 9, query), code(40401));
});

test('a filtered anchor never exposes the remaining thread', async () => {
  const event = fixture();
  event.db.execute = (sql, binds) => {
    assert.match(sql, /p.author_id = a.author_id/);
    assert.equal(binds.viewer_id, 9);
    return { rows: [{ POST_ID: 2, AUTHOR_ID: 17, THREAD_ID: 3, CREATED_AT: new Date(0) }] };
  };
  await assert.rejects(api.b31GetPostThread(event, 1, 9), code(40401));
});

const registration = {
  endpoint: 'https://push.example.org/device/registration',
  keys: {
    p256dh: Buffer.concat([Buffer.of(4), Buffer.alloc(64, 17)]).toString('base64url'),
    auth: Buffer.alloc(16, 34).toString('base64url')
  }
};

test('push registration locks before lookup and quota but still permits renewal at capacity', async () => {
  for (const renew of [false, true]) {
    const event = fixture();
    const { db } = event;
    const steps = [];
    db.one = (sql, binds) => {
      if (sql.includes('FROM n_users')) {
        assert.match(sql, /FOR UPDATE WAIT 5/);
        assert.equal(binds.user_id, 7);
        steps.push('lock');
        return { USER_ID: 7 };
      }
      if (sql.includes('endpoint = :endpoint')) {
        assert.equal(binds.user_id, 7);
        steps.push('lookup');
        return renew ? { SUBSCRIPTION_ID: 'sub' } : null;
      }
      if (sql.includes('COUNT(*)')) {
        steps.push('count');
        return { CNT: 10 };
      }
      assert.equal(binds.subscription_id, 'sub');
      steps.push('saved');
      return { SUBSCRIPTION_ID: 'sub', USER_ID: 7, ENDPOINT: registration.endpoint,
        CREATED_AT: new Date(0), UPDATED_AT: new Date(0) };
    };
    db.write = (sql, binds, autoCommit) => {
      assert.match(sql, /UPDATE n_push_subscriptions/);
      assert.equal(autoCommit, false);
      assert.equal(binds.subscription_id, 'sub');
      steps.push('renew');
      return 1;
    };
    const pending = api.b31UpsertPushSubscription(event, 7, registration);
    if (renew) {
      assert.equal((await pending).id, 'sub');
      assert.deepEqual(steps, ['lock', 'lookup', 'renew', 'saved']);
      assert.equal(db.commits, 1);
    } else {
      await assert.rejects(pending, code(42201));
      assert.deepEqual(steps, ['lock', 'lookup', 'count']);
      assert.equal(db.rollbacks, 1);
    }
  }
});

for (const platform of ['apns', 'fcm']) test(`${platform} locks, reuses owner and never exposes tokens in GET or POST`, async () => {
  const event = fixture();
  const { db } = event;
  const token = platform === 'apns' ? 'AB'.repeat(32) : 'a-B:'.repeat(1000);
  const canonical = platform === 'apns' ? token.toLowerCase() : token;
  const input = { platform, deviceToken: token, userAgent: token };
  const actions = [];
  let record, duplicate = false;
  db.one = (sql, binds) => {
    if (sql.includes('FROM n_users')) { actions.push('lock'); return { USER_ID: 7 }; }
    if (sql.includes('device_token = :device_token')) {
      assert.equal(binds.device_token, canonical);
      assert.equal(binds.platform, platform);
      actions.push('find');
      return duplicate ? null : record;
    }
    if (sql.includes('COUNT(*)')) { actions.push('count'); return { CNT: 9 }; }
    assert.equal(binds.subscription_id, record.SUBSCRIPTION_ID);
    return record;
  };
  db.write = (sql, binds, autoCommit) => {
    assert.equal(autoCommit, false);
    if (sql.includes('UPDATE n_push_subscriptions')) { actions.push('renew'); return 1; }
    actions.push('insert');
    assert.match(sql, /IGNORE_ROW_ON_DUPKEY_INDEX\(n_push_subscriptions, uq_push_device_token\)/);
    assert.equal(binds.endpoint, 'native:' + binds.subscription_id);
    assert.equal(binds.device_token, canonical);
    assert.equal(binds.user_agent, null);
    if (duplicate) return 0;
    record = { SUBSCRIPTION_ID: binds.subscription_id, USER_ID: 7, PLATFORM: platform,
      ENDPOINT: binds.endpoint, USER_AGENT: token, DEVICE_TOKEN: canonical, P256DH: 'private', AUTH_SECRET: 'secret',
      CREATED_AT: new Date(0), UPDATED_AT: new Date(0) };
    return 1;
  };
  db.rows = (sql, binds) => {
    assert.equal(binds.user_id, 7);
    assert.doesNotMatch(sql, /device_token|auth_secret|p256dh/i);
    return [record];
  };
  const result = await api.b31UpsertPushSubscription(event, 7, input);
  assert.equal(result.hasDeviceToken, true);
  assert.equal(result.platform, platform);
  assert.equal(result.endpoint, '');
  assert.equal(result.userAgent, '');
  assert.doesNotMatch(JSON.stringify(result), /private|secret|native:|deviceToken/);
  assert.equal((await api.b31UpsertPushSubscription(event, 7, input)).id, result.id);
  assert.deepEqual(await api.b31ListPushSubscriptions(event, 7), [result]);
  assert.deepEqual(actions, ['lock', 'find', 'count', 'insert', 'lock', 'find', 'renew']);
  duplicate = true;
  await assert.rejects(api.b31UpsertPushSubscription(event, 8, input), code(42201));
  assert.equal(db.commits, 2);
  assert.equal(db.rollbacks, 1);
});

test('a lost endpoint race rolls back without reading the other account or claiming a receipt', async () => {
  for (const rows of [0, 2]) {
    const event = fixture();
    const { db } = event;
    const writes = [];
    db.one = (sql, binds) => {
      assert.equal(binds.user_id, 7);
      if (sql.includes('FROM n_users')) return { USER_ID: 7 };
      if (sql.includes('endpoint = :endpoint')) return null;
      if (sql.includes('COUNT(*)')) return { CNT: 0 };
      assert.fail('unexpected readback');
    };
    db.write = (sql, binds, autoCommit) => {
      writes.push([sql.includes('/*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, uq_push_endpoint) */'), binds.user_id, binds.endpoint, autoCommit]);
      return rows;
    };
    await assert.rejects(api.b31UpsertPushSubscription(event, 7, registration), code(rows === 0 ? 42201 : 50301));
    assert.deepEqual(writes, [[true, 7, registration.endpoint, false]]);
    assert.deepEqual([db.commits, db.rollbacks], [0, 1]);
  }
});

test('push deletion requires one owner-scoped write and rolls back missing or locked subscriptions', async () => {
  for (const rows of [1, 0, 2, null]) {
    const event = fixture();
    let locked = false;
    event.db.one = (sql, binds) => {
      assert.match(sql, /FROM n_users .*FOR UPDATE WAIT 5/);
      assert.equal(binds.user_id, 7);
      if (rows === null) throw new Error('busy');
      locked = true;
      return { USER_ID: 7 };
    };
    event.db.write = (sql, binds, autoCommit) => {
      assert.ok(locked);
      assert.match(sql, /DELETE FROM n_push_subscriptions WHERE subscription_id = :id AND user_id = :user_id/);
      assert.deepEqual(binds, { id: 'sub', user_id: 7 });
      assert.equal(autoCommit, false);
      return rows;
    };
    const request = api.b31DeletePushSubscription(event, 7, 'sub');
    if (rows === 1) assert.deepEqual(await request, { deleted: true, id: 'sub' });
    else await assert.rejects(request, code(rows === 0 ? 40401 : 50301));
    assert.equal(event.db.commits, rows === 1 ? 1 : 0);
    assert.equal(event.db.rollbacks, rows === 1 ? 0 : 1);
  }
});
