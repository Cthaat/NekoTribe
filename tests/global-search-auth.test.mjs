import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchModule } from './helpers/global-search.mjs';

const { default: authenticate } = await searchModule("export {default} from './server/middleware/auth'", {
  h3: `export const createError=d=>Object.assign(Error(),d),defineEventHandler=f=>f,getCookie=e=>e.cookie,
    getHeader=e=>e.header,getRequestURL=e=>new URL(e.path,'http://localhost'),setResponseHeader=()=>{};`,
  '#imports': 'export const useRuntimeConfig=()=>({accessSecret:"fixture"})',
  jsonwebtoken: 'export default {}',
  '../utils/global-search-context': 'export const searchRequestKey=e=>e.enabled',
  '../utils/auth-session-token': `export const verifyV2SessionToken=token=>token==='good'?
    {userId:7,sessionId:'s',jti:'j',type:'access'}:null`,
  '../utils/auth-session': 'export const touchActiveSession=c=>c.active'
});
function request(path, values={}) {
  const c={active:true,execute:async()=>({rows:[]}),close:async()=>{},...values.connection};
  return {path,enabled:true,method:'GET',...values,context:{getOracleConnection:async()=>c}};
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
