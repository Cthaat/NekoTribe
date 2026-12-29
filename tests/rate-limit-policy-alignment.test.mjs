import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { listenForFetch } from './helpers/loopback-listener.mjs';
import { responseRequestId } from '../app/utils/apiHeaders.ts';

const root = fileURLToPath(new URL('../',import.meta.url));
const policy = JSON.parse(await readFile(new URL('../specifications/requirements/rate-limit-policy-v1.json',import.meta.url)));
const tiers = {
  auth:[10,60,'fail-closed'],ai:[10,60,'fail-closed'],transfer:[10,60,'fail-open'],
  write:[40,10,'fail-open'],read:[100,10,'fail-open']
};

async function bundle(contents,options={}) {
  const result = await build({
    stdin:{contents,resolveDir:root,loader:'ts'},bundle:true,write:false,platform:'node',format:'esm',...options
  });
  return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
}

const server = await bundle([
  "export {v2Admission,rateLimitRedisFailures} from './server/middleware/rate-limit';",
  "export {createApp,defineEventHandler,toNodeListener} from 'h3';"
].join('\n'));

async function fixture(t) {
  const warnings = [];
  t.mock.method(console,'warn',(...args)=>warnings.push(args));
  for (const key of ['NEKO_MEDIA_DRAFT_COMPILED','NEKO_NUXT_B23_TRANSLATION_DRAFT',
    'NEKO_NUXT_B23_POST_SUMMARY_DRAFT','NEKO_NUXT_B23_CHANNEL_DIGEST_DRAFT']) {
    const old = process.env[key];
    process.env[key] = '1';
    t.after(()=>{ if (old===undefined) delete process.env[key]; else process.env[key]=old; });
  }
  const state = {calls:[],dispatched:0,warnings};
  const app = server.createApp({onError(error,event) {
    event.node.res.statusCode = error.statusCode;
    event.node.res.end(JSON.stringify({statusCode:error.statusCode,data:error.data}));
  }});
  app.use(server.defineEventHandler(event=>{
    const {redis,ttlMs,reply} = state.input;
    if (redis==='missing') return;
    const client = {
      status:redis==='disconnected' ? 'reconnecting' : 'ready',
      async eval(_script,keys,key,limit,window) {
        state.calls.push({keys,key,limit,window});
        if (redis==='command-error') throw Error('sensitive redis://user:password@host');
        if (redis==='invalid-reply') return reply ?? [1,limit,window];
        return ttlMs===undefined ? [1,limit-1,window] : [0,0,ttlMs];
      }
    };
    event.context.redis = state.input.generalOnly ? client : {eval:async()=>[1,1,1]};
    if (!state.input.generalOnly) event.context.aiQuotaRedis = client;
  }));
  app.use(server.v2Admission);
  app.use(server.defineEventHandler(()=>{ state.dispatched++; return {ok:true}; }));
  const listener = createServer(server.toNodeListener(app));
  const base = await listenForFetch(listener);
  t.after(()=>new Promise(resolve=>listener.close(resolve)));
  state.send = async input=>{
    state.input = input;
    const [method,path] = input.request.split(' ');
    return fetch(base+path,{method,headers:{'content-type':'multipart/form-data','authorization':'Bearer sensitive'}});
  };
  return state;
}

test('D4 shared policy pins the five independent B0.1 buckets and failure semantics',()=>{
  assert.equal(policy.id,'rate-limit-policy-v1');
  assert.deepEqual(policy.order,Object.keys(tiers));
  assert.equal(policy.window.keyPrefix,'neko:v2:admission:1');
  assert.deepEqual(Object.fromEntries(Object.entries(policy.tiers).map(([name,p])=>
    [name,[p.limit,p.windowSeconds,p.redisUnavailable]])),tiers);
  assert.deepEqual([policy.rejection.status,policy.rejection.code,policy.rejection.retryAfter],[429,42901,'RateLimit-Reset']);
  assert.deepEqual(policy.redisFailure.failClosed,{status:503,code:50301,retryAfterSeconds:1,dispatch:false});
  assert.equal(new Set(policy.cases.map(row=>row.id)).size,policy.cases.length);
  assert.deepEqual(new Set(policy.cases.filter(row=>row.input.redis).map(row=>row.expect.tier)),new Set(policy.order));
});

test('D4 cross-backend vectors match the Nuxt HTTP boundary, counters and sanitized warnings',async t=>{
  const f = await fixture(t);
  for (const {id,input,expect} of policy.cases) {
    const {tier} = expect;
    const [limit,seconds,action] = tiers[tier];
    const before = server.rateLimitRedisFailures();
    const {dispatched} = f;
    const response = await f.send(input);
    assert.equal(response.status,expect.status ?? 200,id);
    assert.equal(f.dispatched-dispatched,Number(expect.dispatch ?? !expect.status),id);
    assert.equal(response.headers.get('retry-after'),expect.retryAfterSeconds ? String(expect.retryAfterSeconds) : null,id);
    if (input.redis) {
      before[tier]++;
      assert.deepEqual(f.warnings.pop(),['[rate-limit]',{event:'redis:unavailable',tier,action,count:before[tier]}],id);
      for (const header of policy.window.headers) assert.equal(response.headers.has(header),false,id);
    } else {
      const call = f.calls.at(-1);
      assert.ok(call.key.startsWith('neko:v2:admission:1:'+tier+':'),id);
      assert.deepEqual([call.keys,call.limit,call.window],[1,limit,seconds*1000],id);
      assert.deepEqual(policy.window.headers.map(name=>response.headers.get(name)),
        [String(limit),String(expect.status ? 0 : limit-1),String(expect.retryAfterSeconds ?? seconds)],id);
    }
    assert.deepEqual(server.rateLimitRedisFailures(),before,id);
    const text = await response.text();
    assert.doesNotMatch(text,/sensitive|redis:|password/);
    if (expect.bodyBytes===0) assert.equal(text,'');
    if (expect.code) {
      const {data} = JSON.parse(text);
      assert.ok(data.message);
      assert.deepEqual(data,{code:expect.code,message:data.message,data:null,meta:null},id);
    }
  }
  assert.deepEqual(f.warnings,[]);
});

test('D4 every declared selector, auth exception and feature gate maps to its own bucket',async t=>{
  const f = await fixture(t);
  const check = async (template,tier)=>{
    const request = template.replace('* /auth/**','GET /auth/oauth/github/callback')
      .replace('/**','/other').replace('{id}','42').replace(' /',' /api/v2/');
    const count = f.calls.length;
    const response = await f.send({request});
    assert.equal(response.status,200,request);
    assert.equal(f.calls.length,count+1,request);
    assert.ok(f.calls.at(-1).key.startsWith(policy.window.keyPrefix+':'+tier+':'),request);
  };
  for (const [tier,rule] of Object.entries(policy.tiers)) {
    for (const route of [...rule.routes ?? [],...rule.enabledRoutes ?? []]) await check(route,tier);
    for (const exception of rule.except ?? []) await check(exception,exception.startsWith('GET ') ? 'read' : 'write');
  }
  process.env.NEKO_MEDIA_DRAFT_COMPILED = '0';
  process.env.NEKO_NUXT_B23_TRANSLATION_DRAFT = '0';
  process.env.NEKO_NUXT_B23_POST_SUMMARY_DRAFT = '0';
  process.env.NEKO_NUXT_B23_CHANNEL_DIGEST_DRAFT = '0';
  for (const tier of ['ai','transfer']) {
    for (const route of policy.tiers[tier].enabledRoutes) await check(route,'write');
  }
});

test('D4 missing, offline, throwing or malformed Redis never bypasses auth and AI',async t=>{
  const f = await fixture(t);
  for (const request of ['POST /api/v2/auth/otp','POST /api/v2/ai/conversations/1/group-generate']) {
    for (const redis of policy.redisFailure.conditions) {
      const calls = f.calls.length;
      const response = await f.send({request,redis});
      assert.equal(response.status,503);
      if (['missing','disconnected'].includes(redis)) assert.equal(f.calls.length,calls);
    }
    for (const reply of [[1,0,60001],[0,1,5],[1,0,-1],[1,0],[1,,0],[2,0,0],['1',0,0]]) {
      assert.equal((await f.send({request,redis:'invalid-reply',reply})).status,503);
    }
    assert.equal((await f.send({request,redis:'command-error',generalOnly:true})).status,503);
  }
  assert.equal((await f.send({request:'POST /api/v2/ai/translate',generalOnly:true})).status,503);
  assert.equal(f.dispatched,0);
  assert.doesNotMatch(JSON.stringify(f.warnings),/sensitive|password|127\.0\.0\.1|\/api\//);
});

test('D4 denial has a bounded delay on every tier and bypasses stay outside Redis',async t=>{
  const f = await fixture(t);
  for (const request of ['POST /api/v2/auth/tokens','POST /api/v2/ai/translate','POST /api/v2/media',
    'DELETE /api/v2/posts/1','GET /api/v2/posts']) {
    const response = await f.send({request,ttlMs:2000});
    assert.equal(response.status,429);
    assert.equal(response.headers.get('retry-after'),'2');
    assert.equal(response.headers.get('ratelimit-reset'),'2');
    assert.equal((await response.json()).data.code,42901);
  }
  assert.equal(f.dispatched,0);
  for (const request of ['OPTIONS /api/v2/auth/tokens','POST /api/v2/integrations/sentiment-flow/auth/login','GET /api/health']) {
    await f.send({request});
  }
  assert.equal(f.calls.length,5);
  assert.equal(f.dispatched,3);
});

test('D5 only accepts one case-insensitive server request ID with the shared ASCII grammar',()=>{
  for (const id of ['a','Server.1_2:3-4','A'.repeat(64)]) {
    assert.equal(responseRequestId(new Headers({'X-Request-Id':id})),id);
    assert.equal(responseRequestId({'X-ReQueSt-ID':id}),id);
  }
  for (const id of ['','a'.repeat(65),'.start',' whitespace','trailing\n','a\r\nSet-Cookie: x','a,b','a/b','中文',['one'],1]) {
    assert.equal(responseRequestId({'x-request-id':id}),undefined);
  }
  assert.equal(responseRequestId({'X-Request-Id':'one','x-request-id':'two'}),undefined);
  assert.equal(responseRequestId(new Headers([['X-Request-Id','one'],['X-Request-Id','two']])),undefined);
  assert.equal(responseRequestId({get(){throw Error('offline');}}),undefined);
});

test('D5 apiFetch reports only the final validated server reference, retaining 429 retry semantics',async t=>{
  const logs = [],responses = [];
  globalThis.__traceFixture = {logs,responses};
  t.after(()=>{ delete globalThis.__traceFixture; });
  const web = await bundle("export {apiFetch,apiErrorReference} from './app/composables/useApi'; export {otpRetryDelay} from './app/utils/otpRetryAfter';",{
    alias:{'~':root+'app'},
    banner:{js:[
      'const window={location:{origin:"https://example.test"}};',
      'const owner={$config:{public:{apiBase:""}},runWithContext:fn=>fn()};',
      'const tryUseNuxtApp=()=>owner,useRoute=()=>({path:"/view",fullPath:"/view?cookie=sensitive"});',
      'const console={info:(...v)=>globalThis.__traceFixture.logs.push(v),error:(...v)=>globalThis.__traceFixture.logs.push(v)};',
      'const $fetch=async()=>{throw globalThis.__traceFixture.responses.shift()};'
    ].join('\n')},
    plugins:[{name:'offline',setup(builder){
      builder.onResolve({filter:/^(vue|~\/stores\/user)$/},args=>({path:args.path,namespace:'stub'}));
      builder.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:
        'export const getCurrentInstance=()=>null,usePreferenceStore=()=>({refreshAccessToken:async()=>{}});'}));
    }}]
  });
  const failure = (status,id)=>Object.freeze(Object.assign(Error('Denied'),{
    response:{status,headers:new Headers({'X-REQUEST-ID':id,'Retry-After':'7','Set-Cookie':'sensitive'}),
      _data:{message:'Denied',requestId:'forged',token:'sensitive',privateKey:'sensitive'}}
  }));
  for (const [status,id,expected] of [[429,'server-id','server-id'],[503,'bad id',undefined],[503,'after-refresh','after-refresh']]) {
    if (id==='after-refresh') responses.push(failure(401,'before-refresh'));
    responses.push(failure(status,id));
    await assert.rejects(web.apiFetch('/api/v2/posts?token=sensitive',{
      query:{cookie:'sensitive'},headers:{Authorization:'Bearer sensitive'}
    }),error=>{
      assert.equal(error.requestId,expected);
      assert.equal(error.statusCode,status);
      assert.equal(error.message,'Denied');
      assert.equal(error.data.message,'Denied');
      if (status===429) assert.equal(web.otpRetryDelay(error),7);
      assert.deepEqual(web.apiErrorReference(error),{statusCode:status,...(expected ? {requestId:expected} : {})});
      assert.doesNotMatch(JSON.stringify(error),/sensitive|forged/);
      return true;
    });
    assert.equal(logs.at(-1)[1].error.requestId,expected);
    assert.equal(responses.length,0);
  }
  assert.doesNotMatch(JSON.stringify(logs),/sensitive|forged|bad id|before-refresh/);
});
