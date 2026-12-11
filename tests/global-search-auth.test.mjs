import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchModule } from './helpers/global-search.mjs';

const { authenticate, bindSearchRequest, v2WithConnection } = await searchModule(`
  export {default as authenticate} from './server/middleware/auth';
  export {bindSearchRequest} from './server/utils/global-search-context';
  export {v2WithConnection} from './server/utils/v2';
`, {
  h3: `export const createError=d=>Object.assign(Error(),d),isError=e=>Number.isInteger(e?.statusCode),defineEventHandler=f=>f,getCookie=e=>e.cookie,
    getHeader=e=>e.header,getRequestURL=e=>new URL(e.path,'http://localhost'),
    getResponseHeader=(e,k)=>e.headers[k],setResponseHeader=(e,k,v)=>{e.headers[k]=v},
    removeResponseHeader=(e,k)=>{delete e.headers[k]},getQuery=()=>({}),getRouterParam=()=>null,readBody=()=>null,send=(e,b)=>b,setResponseStatus=()=>{};`,
  '#imports': 'export const useRuntimeConfig=()=>({accessSecret:"fixture"})',
  jsonwebtoken: 'export default {}',
  './api-cache': 'export const readApiResponseCache=()=>null,writeApiResponseCache=()=>{},invalidateApiResponseCache=()=>{},shouldInvalidateApiResponseCache=()=>false',
  './logging': 'export const getRequestLogContext=()=>null,logError=()=>{},logInfo=()=>{},serializeLogError=()=>({})',
  './client-ip': 'export const getClientIp=()=>null',
  '../utils/auth-session-token': `export const verifyV2SessionToken=token=>token==='good'?
    {userId:7,sessionId:'s',jti:'j',type:'access'}:null`,
  '../utils/auth-session': 'export const touchActiveSession=c=>c.touch ? c.touch() : c.active,readActiveSession=()=>false'
});
function request(path, values={}) {
  const c={active:true,execute:async()=>({rows:[]}),close:async()=>{},...values.connection};
  const event = {path,method:'GET',headers:{},...values,context:{getOracleConnection:async()=>c}};
  if (values.enabled !== false) bindSearchRequest(event,Buffer.alloc(32));
  return event;
}
test('only registered draft search GETs allow missing credentials', async () => {
  await authenticate(request('/api/v2/search'));
  for (const event of [request('/api/v2/search',{enabled:false}),request('/api/v2/users/me/search-history'),
    request('/api/v2/search',{header:'Bearer bad'}),request('/api/v2/search',{header:'Basic good'}),
    request('/api/v2/search',{cookie:'',header:'Bearer good'}),
    request('/api/v2/search',{cookie:'bad',header:'Bearer good'})])
    await assert.rejects(authenticate(event),{statusCode:401});
});
test('forbidden depends on a still-valid session and never authenticates a revoked token', async () => {
  const stale=request('/api/v2/search',{cookie:'good',connection:{active:false}});
  await assert.rejects(authenticate(stale),{statusCode:401});
  const forbidden=request('/api/v2/search',{cookie:'good',connection:{active:false,execute:async(sql,binds)=>{
    assert.match(sql,/revoked_at IS NULL/);assert.match(sql,/access_token_expires_at > CURRENT_TIMESTAMP/);
    assert.deepEqual(binds,{owner:7,sid:'s',jti:'j'});return {rows:[[1]]};
  }}});
  await assert.rejects(authenticate(forbidden),{statusCode:403,data:{code:40301,data:null,meta:null,message:'账号不可用'}});
  const allowed=request('/api/v2/users/me/search-history',{cookie:'good'});
  await authenticate(allowed);assert.equal(allowed.context.auth.userId,7);
});

const dependencyFailure = () => { throw Error('private driver diagnostic'); };
const unavailable = {statusCode:503,data:{code:50301,message:'搜索服务暂不可用',data:null,meta:null}};
const unauthorized = {statusCode:401,data:{code:40101,message:'Token无效或已过期',data:null,meta:null}};
const internalError = {statusCode:500,data:{code:50001,message:'服务器内部错误',data:null,meta:null}};

test('auth dependency errors stay distinct from a rejected token or session', async () => {
  for (const enabled of [true,false]) {
    for (const stage of ['acquire','touch','account','close']) {
      const connection = {
        active: stage !== 'account',
        touch: stage === 'touch' ? dependencyFailure : undefined,
        execute: dependencyFailure,
        close: stage === 'close' ? dependencyFailure : async()=>{}
      };
      const event = request('/api/v2/users/me/search-history',{enabled,cookie:'good',connection});
      if (stage === 'acquire') event.context.getOracleConnection = dependencyFailure;
      await assert.rejects(authenticate(event), enabled ? unavailable : unauthorized);
      assert.equal(event.context.auth,undefined);
    }
  }
  const invalid = request('/api/v2/search',{cookie:'bad'});
  let acquisitions = 0;
  invalid.context.getOracleConnection = () => { acquisitions++; dependencyFailure(); };
  await assert.rejects(authenticate(invalid),unauthorized);
  assert.equal(acquisitions,0);
});

test('business acquisition and close failures use the request scope and restore prior cookies', async () => {
  for (const enabled of [true,false]) {
    const expected = enabled ? unavailable : internalError;
    const event = request('/api/v2/search',{enabled});
    let calls = 0;
    const business = async () => { calls++; event.headers['set-cookie'] = 'new'; return {}; };
    event.context.getOracleConnection = dependencyFailure;
    await assert.rejects(v2WithConnection(event,business),expected);
    assert.equal(calls,0);
    event.context.getOracleConnection = async () => ({close:dependencyFailure});
    for (const before of [undefined,['previous']]) {
      event.headers = before ? {'set-cookie':before} : {};
      await assert.rejects(v2WithConnection(event,business),expected);
      assert.deepEqual(event.headers['set-cookie'],before);
    }
    assert.equal(calls,2);
  }
});
