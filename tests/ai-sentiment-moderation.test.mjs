import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Exercise the real queue mapper, optional adapter and circuit together.
const stubs = {
  '~/server/database/readiness':'export const requireFeatureSchema=()=>{}',
  '~/server/models/v2':'export const v2GetPostMedia=()=>[],v2MapPublicUser=()=>({}),v2RequirePublicUser=null',
  './moderation-user-queue':'export const readModerationUsers=null',
  h3:'export const setResponseHeader=()=>{}',
  '~/server/utils/v2':`
    export const v2Auth=()=>({userId:42}),v2Forbidden=()=>{throw Error('forbidden')},
      v2One=(_,sql,b)=>b.post_id ? {EXCERPT:'example'} : {USERNAME:'reviewer'},
      v2Rows=(_,sql,b)=>b.target_id ? [] : [{CASE_ID:7,POST_ID:9,CONTENT:'example',TOTAL:1}],
      v2Page=()=>({page:1,page_size:10,start:1,end:10}),v2PageMeta=(_,__,total)=>({total}),
      v2QueryString=(_,key,fallback='')=>key==='sentiment_signal'?'1':fallback,
      v2Ok=(data,_,meta)=>({data,meta}),v2Number=x=>Number(x??0),v2String=x=>x??'',
      v2Body=null,v2DateString=()=>null,v2StringOrNull=null;
  `
};
const bundle = await build({
  entryPoints:['server/services/v2/moderation.ts'],bundle:true,write:false,platform:'node',format:'esm',
  plugins:[{name:'queue-fixture',setup(b) {
    b.onResolve({filter:/.*/},a=>Object.hasOwn(stubs,a.path)?{path:a.path,namespace:'stub'}:undefined);
    b.onLoad({filter:/.*/,namespace:'stub'},a=>({contents:stubs[a.path]}));
  }}]
});
const {v2ListModerationContent} = await import('data:text/javascript;base64,' +
  Buffer.from(bundle.outputFiles[0].text).toString('base64'));

test('disabled, 404, timeout and open circuit preserve the queue until a successful probe', async t => {
  const url = 'http://sentimentflow:8846/api/predict/';
  const env = {AI_SENTIMENTFLOW_ENABLED:'0',AI_SENTIMENTFLOW_URL:url,AI_SENTIMENTFLOW_TOKEN:'',
    MODERATION_ADMIN_ACCOUNTS:'reviewer',MODERATION_ALLOW_ALL:'0'};
  for (const [key,value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(()=>{ if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    process.env[key] = value;
  }
  let now = 1000, mode = '404';
  const requests = [], deadlines = [];
  t.mock.method(Date,'now',()=>now);
  t.mock.method(AbortSignal,'timeout',ms=>{
    deadlines.push(ms);
    return mode === 'timeout' ? AbortSignal.abort() : new AbortController().signal;
  });
  const prediction = {label:'neutral',confidence:0.9};
  t.mock.method(globalThis,'fetch',async (endpoint,{signal})=>{
    requests.push(endpoint.href);
    signal.throwIfAborted();
    return mode === '404' ? new Response(null,{status:404}) : Response.json({prediction});
  });
  const read = () => v2ListModerationContent({},{});
  const base = await read();
  assert.equal(base.meta.total,1);
  assert.equal(base.data[0].post_id,9);
  assert.equal(requests.length,0);
  process.env.AI_SENTIMENTFLOW_ENABLED = '1';
  assert.deepEqual(await read(),base);
  mode = 'timeout';
  assert.deepEqual(await read(),base);
  assert.deepEqual(await read(),base);
  assert.deepEqual(requests,[url,url,url]);
  assert.deepEqual(deadlines,[1200,1200,1200]);
  mode = 'ok';
  now += 29999;
  assert.deepEqual(await read(),base);
  assert.equal(requests.length,3);
  now++;
  for (let i=0; i<2; i++) {
    const result = await read();
    assert.deepEqual(result.data,[{...base.data[0],sentiment_signal:prediction}]);
  }
  assert.equal(requests.length,5);
});
