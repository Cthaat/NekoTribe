import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const built = await build({
  stdin: {
    contents: `
      export * from './server/services/b31/post-threads.ts';
      export * from './server/services/b31/user-lists.ts';
      export * from './server/services/b31/async-exports.ts';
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

test('B3.1 PR B registers all 18 handlers by default and disables when NUXT_B31_ENABLE=0', () => {
  const prev = process.env.NUXT_B31_ENABLE;
  try {
    delete process.env.NUXT_B31_ENABLE;
    assert.equal(b31.b31NitroHandlers(import.meta.url).length, 18);
    process.env.NUXT_B31_ENABLE = '0';
    assert.deepEqual(b31.b31NitroHandlers(import.meta.url), []);
    process.env.NUXT_B31_ENABLE = '1';
    assert.equal(b31.b31NitroHandlers(import.meta.url).length, 18);
  } finally {
    if (prev === undefined) delete process.env.NUXT_B31_ENABLE;
    else process.env.NUXT_B31_ENABLE = prev;
  }
});

test('Post threads enforce 1..25 limit and visibility filters', () => {
  const threads = b31.createPostThreadStore();
  assert.throws(() => threads.createThread(1, []), err => err?.data?.code === 42201);
  assert.throws(() => threads.createThread(1, new Array(26).fill('ok')), err => err?.data?.code === 42201);

  const created = threads.createThread(1, ['Part 1', 'Part 2', 'Part 3'], 'public');
  assert.equal(created.posts.length, 3);
  assert.deepEqual(created.posts.map(p => p.threadPosition), [1, 2, 3]);
  assert.equal(threads.getThread(created.posts[1].id, { viewerId: 2 }).posts.length, 3);
  assert.throws(
    () => threads.getThread(created.posts[0].id, { viewerId: 2, isBlockedPair: () => true }),
    err => err?.data?.code === 40401
  );
});

test('Custom lists enforce quotas, private 40401 anti-enumeration, and bidirectional block 42201', () => {
  const blocked = new Set(['1:99']);
  const isBlockedPair = (a, b) => blocked.has(`${a}:${b}`) || blocked.has(`${b}:${a}`);
  const lists = b31.createUserListStore({ isBlockedPair });

  for (let i = 0; i < 20; i++) lists.create(1, { name: `List ${i}`, visibility: i === 0 ? 'private' : 'public' });
  assert.throws(() => lists.create(1, { name: 'Overflow' }), err => err?.data?.code === 42201);

  assert.throws(() => lists.get(1, 2), err => err?.data?.code === 40401);
  assert.equal(lists.get(1, 1).visibility, 'private');
  assert.equal(lists.get(2, 2).visibility, 'public');

  assert.throws(() => lists.addMember(1, 1, 99), err => err?.data?.code === 42201);
  for (let m = 100; m < 300; m++) lists.addMember(1, 1, m);
  assert.equal(lists.get(1, 1).memberCount, 200);
  assert.throws(() => lists.addMember(1, 1, 999), err => err?.data?.code === 42201);
});

test('Async exports enforce concurrency=1 (40901), valid PKZIP archive, and 24h TTL cleanup (41001)', () => {
  const exportsStore = b31.createAccountExportStore();
  const base = new Date('2026-12-01T00:00:00Z');

  const pending = exportsStore.createJob(1, 'json', { deferReady: true, now: base });
  assert.throws(() => exportsStore.createJob(1, 'zip', { now: base }), err => err?.data?.code === 40901);
  assert.throws(() => exportsStore.download(2, pending.id, base), err => err?.data?.code === 40401);
  assert.throws(() => exportsStore.download(1, pending.id, base), err => err?.data?.code === 40901);

  const ready = exportsStore.createJob(2, 'zip', { now: base });
  const file = exportsStore.download(2, ready.id, new Date(base.getTime() + 1000));
  assert.equal(file.contentType, 'application/zip');
  assert.equal(file.payload.readUInt32LE(0), 0x04034b50);
  assert.ok(file.payload.includes(Buffer.from('manifest.json')));

  const expiredAt = new Date(base.getTime() + 86400 * 1000);
  assert.throws(() => exportsStore.download(2, ready.id, expiredAt), err => err?.data?.code === 41001);
  assert.equal(exportsStore.getStatus(2, ready.id, expiredAt).status, 'expired');
  assert.equal(exportsStore.getStatus(2, ready.id, expiredAt).artifactBytes, null);
});
