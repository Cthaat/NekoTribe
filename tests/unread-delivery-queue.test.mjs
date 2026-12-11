import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const stubs = {
  '#imports': 'export const defineNitroPlugin = f => f',
  '../services/v2/unread-policy': 'export const unreadModerators = async () => "[]"',
  '../utils/redis': 'export const getRedisPublisher = () => null, REDIS_CHANNELS = {}',
  '../utils/unread-redis': 'export const unreadRedisCommand = () => {}',
  '../utils/oracle': 'export const getOracleConnection = () => globalThis.delivery.open()',
  '../utils/v2': 'export const v2Rows = (db, sql, binds) => db.rows(sql, binds)',
  '../utils/wsSession': 'export const WS_SERVER_ID = "local", sendWsNotificationToUser = id => globalThis.delivery.send(id)'
};
const bundle = await build({stdin: {resolveDir:fileURLToPath(new URL('../',import.meta.url)),contents:
  "export {default as start} from './server/handlers/unread-delivery'; export * from './server/services/v2/unread-hints'"},
  bundle:true, platform:'node', format:'esm', write:false, plugins:[{name:'delivery', setup(b) {
    b.onResolve({filter:/.*/}, a => Object.hasOwn(stubs,a.path) ? {namespace:'stub',path:a.path} : undefined);
    b.onLoad({namespace:'stub',filter:/.*/}, a => ({contents:stubs[a.path]}));
  }}]});
const api = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));

test('writer returns before delivery and audience connection closes before socket checks', async t => {
  const log=[];
  globalThis.delivery={
    open() { log.push('open'); return {
      rows(sql,binds) { assert.match(sql,/FETCH FIRST 32/); assert.equal(binds.id,9); return [{USER_ID:42}]; },
      close() { log.push('close'); }
    }; },
    send(id) { log.push(id); }
  };
  t.after(()=>{delete globalThis.delivery;});
  api.start();
  api.hintAudience('group',9);
  api.hintAudience('group',9);
  api.hintUser(7);
  assert.deepEqual(log,[]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(log,['open','close',42,7]);
});
