import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../server/services/v2/unread-cache.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{name: 'unread-cache-fixture', setup(builder) {
    builder.onResolve({filter: /utils\/(redis|v2)$/}, args => ({path: args.path, namespace: 'fixture'}));
    builder.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: args.path.endsWith('redis')
      ? 'export const getRedisClient=()=>globalThis.unreadCacheFixture'
      : 'export const v2One=(db,sql,binds)=>db.one(sql,binds)'}));
  }}]
});
const {reuseVerifiedRow} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

test('confirmed hits retain origin, committed mutations and unverifiable versions force a fresh read', async t => {
  const entries = new Map();
  globalThis.unreadCacheFixture = {status: 'ready', get: key => entries.get(key) ?? null,
    eval: (_script, _num, key, expected, value) => {
      if ((entries.get(key) ?? '') === expected) entries.set(key, value);
    }};
  t.after(() => {delete globalThis.unreadCacheFixture;});
  let committed = 2, reads = 0, eligible = true;
  const db = {one(sql, binds) {
    if (!binds) return {DBNAME:'nekodb', CONTAINER:'1', OWNER:'NEKO', SCN:committed};
    assert.match(sql, /n_notifications VERSIONS BETWEEN SCN/);
    assert.match(sql, /VERSIONS_ENDSCN > :scn/);
    assert.match(sql, /TIMESTAMP\(9\)\) <= TO_TIMESTAMP\(:expiry/);
    return eligible && binds.scn === committed ? {USABLE:1} : null;
  }};
  const row = {SAMPLED:'2026-11-29T00:00:00.000000000', EXPIRY:null,
    UPDATED_AT:'2026-11-29T00:00:00.000Z', NOTIFICATIONS_UNREAD:1, MENTIONS_UNREAD:0,
    DM_UNREAD:0, CHANNEL_UNREAD:0, GROUP_INVITES_PENDING:0, MODERATION_PENDING:0};
  const fresh = async () => {reads++; return {...row,NOTIFICATIONS_UNREAD:committed};};
  const read = () => reuseVerifiedRow(db, 42, '[]', fresh);
  await read();
  assert.equal((await read()).NOTIFICATIONS_UNREAD, 2);
  assert.equal(reads, 1);
  committed++;
  assert.equal((await read()).NOTIFICATIONS_UNREAD, 3);
  assert.equal(reads, 2);
  eligible = false;
  await read(); await read();
  assert.equal(reads, 4);
  globalThis.unreadCacheFixture.status = 'end';
  await read();
  assert.equal(reads, 5);
});
