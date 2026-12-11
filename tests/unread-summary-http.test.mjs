import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const definitions = {
  'h3': 'export const defineEventHandler=f=>f,getRequestURL=e=>new URL(e.url),setResponseHeader=(e,k,v)=>e.headers[k]=v',
  '../utils/oracle': 'export const getOracleConnection=async()=>globalThis.unreadFixture.open()',
  '../utils/auth-entry-errors': 'export const v2ServiceUnavailable=()=>{throw Object.assign(Error(),{statusCode:503})}',
  '../utils/v2': `export const v2Auth=e=>e.auth,v2Ok=data=>({code:200,message:'success',data,meta:null}),
    v2Forbidden=()=>{throw Object.assign(Error(),{statusCode:403})},v2BadRequest=()=>{throw Object.assign(Error(),{statusCode:400})}`,
  '../../utils/v2': 'export const v2One=(db,sql,binds)=>db.one(sql,binds)',
  './unread-cache': 'export const reuseVerifiedRow=(db,viewer,admins,fresh)=>fresh()',
  './unread-policy': 'export const unreadModerators=async()=>JSON.stringify(["admin"])'
};
const bundle = await build({entryPoints:[root+'server/handlers/unread-summary.get.ts'],bundle:true,
  write:false,format:'esm',platform:'node',plugins:[{name:'unread-boundaries',setup(b) {
    b.onResolve({filter:/.*/},a=>Object.hasOwn(definitions,a.path)?{path:a.path,namespace:'mock'}:undefined);
    b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:definitions[a.path]}));
  }}]});
const {default:handle}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
function request(path='',headers={}) {
  return {auth:{userId:9},url:'https://example.invalid/api/v2/sync/unread-summary'+path,
    headers:{},node:{req:{headers,httpVersionMajor:1}}};
}
test('authorized snapshot uses one read and returns all six counters and original UTC time',async t=>{
  let reads=0;
  const db={close:async()=>{},one(sql,binds){
    reads++;
    assert.match(sql,/FROM n_users u/);
    assert.deepEqual(binds,{viewer:9,admins:'["admin"]'});
    return {NOTIFICATIONS_UNREAD:3,DM_UNREAD:1,CHANNEL_UNREAD:0,MENTIONS_UNREAD:1,
      GROUP_INVITES_PENDING:1,MODERATION_PENDING:0,UPDATED_AT:'2026-11-29T00:00:00.001Z'};
  }};
  globalThis.unreadFixture={open:()=>db};
  t.after(()=>{delete globalThis.unreadFixture});
  const event=request();
  const result=await handle(event);
  assert.equal(reads,1); assert.equal(event.headers['Cache-Control'],'private, no-store');
  assert.deepEqual(result,{code:200,message:'success',meta:null,data:{notifications_unread:3,dm_unread:1,
    channel_unread:0,mentions_unread:1,group_invites_pending:1,moderation_pending:0,updated_at:'2026-11-29T00:00:00.001Z'}});
});
test('invalid input and lost authorization cannot return a partial sample',async t=>{
  t.after(()=>{delete globalThis.unreadFixture});
  for (const path of ['?user_id=9','?page=1','?unexpected=']) await assert.rejects(handle(request(path)),{statusCode:400});
  await assert.rejects(handle(request('',{'content-length':'2'})),{statusCode:400});
  globalThis.unreadFixture={open:()=>({close:async()=>{throw Error('close')},one:async()=>null})};
  await assert.rejects(handle(request()),{statusCode:403});
  globalThis.unreadFixture.open=()=>({close:async()=>{},one:async()=>({})});
  await assert.rejects(handle(request()),{statusCode:503});
  globalThis.unreadFixture.open=()=>{throw Error('private detail')};
  await assert.rejects(handle(request()),{statusCode:503});
});
