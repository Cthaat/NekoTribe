import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../server/services/v2/unread-cache.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{name: 'unread-cache-fixture', setup(builder) {
    builder.onResolve({filter: /^ioredis$/}, () => ({path:pathToFileURL(require.resolve('ioredis')).href,external:true}));
    builder.onResolve({filter: /utils\/(redis|v2)$/}, args => ({path: args.path, namespace: 'fixture'}));
    builder.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: args.path.endsWith('redis')
      ? 'export const getRedisClient=()=>globalThis.unreadCacheFixture'
      : 'export const v2One=(db,sql,binds)=>db.one(sql,binds)'}));
  }}]
});
const {reuseVerifiedRow} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function fixture(t) {
  const entries = new Map();
  const state = {reads:0, committed:2, visible:2, hash:'profile-a', blocked:'', readable:true, proof:true};
  globalThis.unreadCacheFixture = {status:'ready', sendCommand(command) {
    if (command.name === state.blocked) return; // Connected socket never replies.
    if (command.name === 'get') return command.resolve(entries.get(command.args[0]) ?? null);
    const [, , key, prior, value] = command.args;
    if ((entries.get(key) ?? '') === prior) entries.set(key,value);
    command.resolve('OK');
  }};
  t.after(() => {delete globalThis.unreadCacheFixture;});
  const db = {one(sql, binds) {
    if (!binds) {
      assert.match(sql,/p.text_length=LENGTHB\(p.text_vc\)/);
      return {DBNAME:'nekodb', CONTAINER:'1', OWNER:'NEKO', SCN:state.committed,
        PROFILE_HASH:state.hash, INVITE_HASH:'invite-a'};
    }
    assert.match(sql, /n_notifications VERSIONS BETWEEN SCN/);
    assert.match(sql, /VERSIONS_ENDSCN > :scn/);
    assert.match(sql, /TIMESTAMP\(9\)\) <= TO_TIMESTAMP\(:expiry/);
    return state.proof && binds.scn === state.committed ? {USABLE:1} : null;
  }};
  const fresh = async () => {
    if (!state.readable) throw Error('view unavailable');
    const ms = String(++state.reads).padStart(3,'0');
    return {SAMPLED:'2026-11-29T00:00:00.'+ms+'000000', EXPIRY:null,
      UPDATED_AT:'2026-11-29T00:00:00.'+ms+'Z', NOTIFICATIONS_UNREAD:1, MENTIONS_UNREAD:0,
      DM_UNREAD:state.visible, CHANNEL_UNREAD:0, GROUP_INVITES_PENDING:0, MODERATION_PENDING:0};
  };
  return {state, read:() => reuseVerifiedRow(db,42,'[]',fresh)};
}

test('revalidate effective view access, definition, counts and time on a warm cache', async t => {
  const {state,read} = fixture(t);
  const first = await read();
  assert.equal((await read()).UPDATED_AT,first.UPDATED_AT);
  assert.equal(state.reads,2);
  state.readable = false;
  await assert.rejects(read(),/view unavailable/);
  state.readable = true;
  state.hash = 'profile-b';
  const changed = await read();
  assert.notEqual(changed.UPDATED_AT,first.UPDATED_AT);
  state.visible = 0; // A row filter changes while base-table versions stay still.
  assert.equal((await read()).DM_UNREAD,0);
  state.committed++;
  const committed = await read();
  assert.equal((await read()).UPDATED_AT,committed.UPDATED_AT);
  state.proof = false;
  assert.notEqual((await read()).UPDATED_AT,committed.UPDATED_AT);
});

test('a ready Redis transport can fail to answer GET or EVAL without holding the HTTP read', {timeout:3000}, async t => {
  const {state,read} = fixture(t);
  for (const command of ['get','eval']) {
    state.blocked = command;
    assert.equal((await read()).DM_UNREAD,2);
  }
});
