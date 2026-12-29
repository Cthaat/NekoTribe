import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../server/services/v2/unread-summary.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{name: 'unread-cache-fixture', setup(builder) {
    builder.onResolve({filter: /^ioredis$/}, () => ({path:pathToFileURL(require.resolve('ioredis')).href,external:true}));
    builder.onResolve({filter: /unread-policy$/}, () => ({path:'policy',namespace:'policy'}));
    builder.onLoad({filter: /.*/, namespace:'policy'}, () => ({
      contents:'export const unreadModerators=async()=>globalThis.unreadCacheFixture.admins'
    }));
    builder.onResolve({filter: /utils\/(redis|v2)$/}, args => ({path: args.path, namespace: 'fixture'}));
    builder.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: args.path.endsWith('redis')
      ? 'export const getRedisClient=()=>globalThis.unreadCacheFixture'
      : 'export const v2One=(db,sql,binds)=>db.one(sql,binds)'}));
  }}]
});
const url = 'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64');
const originalMode = process.env.NEKO_CACHE_MODE;
process.env.NEKO_CACHE_MODE = 'single-backend';
const {sampleUnreadSummary, unreadSummaryStages} = await import(url);
process.env.NEKO_CACHE_MODE = 'shared';
const shared = await import(url+'#shared');
if (originalMode === undefined) delete process.env.NEKO_CACHE_MODE;
else process.env.NEKO_CACHE_MODE = originalMode;

function fixture(t) {
  const entries = new Map();
  const original = process.env.NEKO_UNREAD_VERIFIED_CACHE;
  process.env.NEKO_UNREAD_VERIFIED_CACHE = '1';
  const state = {reads:0, metadata:0, checks:0, committed:2, visible:2, hash:'profile-a',
    blocked:'', readable:true, proof:true, policy:false, active:true, age:0, expiry:null};
  globalThis.unreadCacheFixture = {status:'ready', admins:'[]', sendCommand(command) {
    if (command.name === state.blocked) return; // Connected socket never replies.
    if (command.name === 'get') return command.resolve(entries.get(command.args[0]) ?? null);
    const [, , key, prior, value] = command.args;
    if ((entries.get(key) ?? '') === prior) entries.set(key,value);
    command.resolve('OK');
  }};
  t.after(() => {
    delete globalThis.unreadCacheFixture;
    if (original === undefined) delete process.env.NEKO_UNREAD_VERIFIED_CACHE;
    else process.env.NEKO_UNREAD_VERIFIED_CACHE = original;
  });
  const db = {one(sql, binds) {
    if (sql.startsWith('WITH sample')) {
      assert.match(sql,/AS dm_unread/);
      return fresh();
    }
    if (sql.includes('DBMS_FLASHBACK')) {
      state.metadata++;
      assert.match(sql,/FROM all_policies/);
      assert.match(sql,/user_id=:viewer AND is_active=1/);
      assert.match(sql,/FROM v_user_profile_public WHERE 1=0/);
      assert.match(sql,/FROM v_group_invite_details WHERE 1=0/);
      if (!state.readable) throw Error('view unavailable');
      if (state.policy || !state.active) return null;
      assert.match(sql,/p.text_length=LENGTHB\(p.text_vc\)/);
      return {DBNAME:'nekodb', CONTAINER:'1', OWNER:'NEKO', SCN:state.committed,
        PROFILE_HASH:state.hash, INVITE_HASH:'invite-a'};
    }
    state.checks++;
    assert.match(sql, /n_notifications VERSIONS BETWEEN SCN/);
    assert.match(sql, /n_group_members VERSIONS BETWEEN SCN/);
    assert.match(sql, /< TO_TIMESTAMP\(:sampled,.*INTERVAL '5' SECOND/);
    assert.match(sql, /VERSIONS_ENDSCN > :scn/);
    assert.match(sql, /TIMESTAMP\(9\)\) <= TO_TIMESTAMP\(:expiry/);
    return state.proof && binds.scn === state.committed && state.age < 5000 &&
      (!binds.expiry || state.now <= binds.expiry) ? {USABLE:1} : null;
  }};
  const fresh = async () => {
    if (!state.readable) throw Error('view unavailable');
    const ms = String(++state.reads).padStart(3,'0');
    if (!state.active) return null;
    const row = {SAMPLED:'2026-11-29T00:00:00.'+ms+'000000', EXPIRY:state.expiry,
      UPDATED_AT:'2026-11-29T00:00:00.'+ms+'Z', NOTIFICATIONS_UNREAD:1, MENTIONS_UNREAD:0,
      DM_UNREAD:state.visible, CHANNEL_UNREAD:0, GROUP_INVITES_PENDING:0, MODERATION_PENDING:0};
    await state.afterSample?.();
    return row;
  };
  return {state, entries, read:(viewer=42) => sampleUnreadSummary(db,viewer), sharedRead:()=>shared.sampleUnreadSummary(db,42)};
}

test('aggregate SQL versus metadata and version SQL across bypass, hit and invalidation', async t => {
  const {state,read,sharedRead} = fixture(t);
  const counts = () => [state.reads,state.metadata,state.checks];
  await sharedRead();
  assert.deepEqual(counts(),[1,0,0]);
  state.reads = 0;
  process.env.NEKO_UNREAD_VERIFIED_CACHE = '0';
  await read(); await read();
  assert.deepEqual(counts(),[2,0,0]);
  process.env.NEKO_UNREAD_VERIFIED_CACHE = '1';
  const cold = await read();
  assert.deepEqual(counts(),[3,1,1]);
  assert.deepEqual(await read(),cold);
  assert.deepEqual(counts(),[3,2,2]);
  state.committed++;
  state.visible = 0;
  assert.equal((await read()).dm_unread,0);
  assert.deepEqual(counts(),[4,3,4]);
  assert.deepEqual(unreadSummaryStages(),{bypass:2,lookup:3,hit:1,aggregate:4});
});

test('revalidate effective view access, definition, counts and time on a warm cache', async t => {
  const {state,read} = fixture(t);
  const first = await read();
  assert.equal((await read()).updated_at,first.updated_at);
  assert.equal(state.reads,1);
  state.readable = false;
  await assert.rejects(read(),/view unavailable/);
  state.readable = true;
  state.hash = 'profile-b';
  const changed = await read();
  assert.notEqual(changed.updated_at,first.updated_at);
  state.policy = true;
  state.visible = 0; // A row filter changes while base-table versions stay still.
  assert.equal((await read()).dm_unread,0);
  state.policy = false;
  state.committed++;
  const committed = await read();
  assert.equal((await read()).updated_at,committed.updated_at);
  state.proof = false;
  assert.notEqual((await read()).updated_at,committed.updated_at);
  state.active = false;
  assert.equal(await read(),null);
});

test('viewer, live allowlist, entry integrity, TTL and exact invite boundary fence hits', async t => {
  const {state,entries,read} = fixture(t);
  state.now = state.expiry = '2026-11-29T00:00:03.000000001';
  const first = await read();
  assert.deepEqual(await read(),first);
  state.now = '2026-11-29T00:00:03.000000002';
  state.expiry = null;
  assert.notDeepEqual(await read(),first);
  state.age = 4999;
  await read();
  assert.equal(state.reads,2);
  state.age = 5000;
  await read();
  assert.equal(state.reads,3);
  state.age = 0;
  const [key,value] = [...entries][0];
  const modified = JSON.parse(value);
  modified.entry.row.DM_UNREAD = 99;
  entries.set(key,JSON.stringify(modified));
  assert.equal((await read()).dm_unread,2);
  await read(43);
  globalThis.unreadCacheFixture.admins = '["admin"]';
  await read();
  assert.equal(state.reads,6);
});

test('a late pre-revocation sample cannot replace a post-commit fill', async t => {
  const {state,read} = fixture(t);
  let current;
  state.afterSample = async () => {
    delete state.afterSample;
    state.committed++;
    state.visible = 0;
    current = await read();
  };
  assert.equal((await read()).dm_unread,2);
  assert.equal(current.dm_unread,0);
  assert.deepEqual(await read(),current);
  assert.equal(state.reads,2);
});

test('a ready Redis transport can fail to answer GET or EVAL without holding the HTTP read', {timeout:3000}, async t => {
  const {state,read} = fixture(t);
  for (const command of ['get','eval']) {
    state.blocked = command;
    assert.equal((await read()).dm_unread,2);
  }
});
