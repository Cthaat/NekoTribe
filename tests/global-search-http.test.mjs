import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { searchModule } from './helpers/global-search.mjs';

const api = await searchModule(`
  export * from './server/services/v2/global-search/http';
  export * from './server/services/v2/global-search/protocol';
`, {
  '../../../utils/global-search-context': 'export const searchRequestKey=e=>e.context.b11SearchKey',
  h3: 'export const isError = error => Number.isInteger(error.statusCode)',
  '../../../utils/v2': `
    export const v2Throw=(statusCode,message)=>{throw Object.assign(Error(message),{statusCode})};
    export const v2BadRequest=m=>v2Throw(400,m), v2NotFound=()=>v2Throw(404,'inactive');
    export const v2Auth=e=>e.context.auth??v2Throw(401,'login'),v2OptionalAuth=e=>e.context.auth;
    export const v2Ok=(data,message='success',meta=null)=>({code:200,message,data,meta});
  `,
  './sources': 'export async function* visibleSources(db,viewer,type){yield* db.sources.filter(s=>type==="all"||s.kind===type)}',
  './history': `
    export const requireHistory=db=>db.ready();
    export const recordHistory=(db,...args)=>db.write(...args);
    export const listHistory=db=>db.list();
    export const deleteHistory=(db,...args)=>db.remove(...args);
  `,
  './trending': `
    export const readTrends=(db,...args)=>db.trends(...args);
    export const writeTrend=async (...args)=>globalThis.searchTrendWrites.push(args);
  `
});

function request(url, viewer) {
  const res = Object.assign(new EventEmitter(),{statusCode:200,writableFinished:false});
  return {context:{b11SearchKey:Buffer.alloc(32),auth:viewer ? {userId:viewer} : null},
    node:{req:{url},res},waitUntil(promise){this.pending=promise}};
}
function database() {
  return { calls:[], sources:[
    {kind:'posts',id:'1',labels:['cats'],anonymous:true},
    {kind:'posts',id:'10',labels:['cat'],anonymous:true},
    {kind:'posts',id:'2',labels:['cat'],anonymous:true},
    {kind:'tags',id:'cat',labels:['cat'],anonymous:true}],
    async execute(sql){assert.equal(sql,'SET TRANSACTION READ ONLY')},async rollback(){},
    ready(){this.calls.push('ready')},write(...args){this.calls.push(args)},
    list(){return {entries:[],next:undefined}},remove(){return 0},trends(){return []}};
}

test('one global page, portable continuation, and successful-response-only event', async t => {
  globalThis.searchTrendWrites=[]; t.after(()=>{delete globalThis.searchTrendWrites});
  const db=database(), event=request('/api/v2/search?q=Cat&limit=2',42);
  const first=await api.searchEntry(api.search)(event,db);
  assert.deepEqual(first.data.sections.posts.map(p=>p.id),['2','10']);
  assert.deepEqual(first.data.counts,{posts:3,tags:1,users:0,groups:0});
  assert.deepEqual(db.calls,['ready',[42,'cat','Cat']]);
  assert.deepEqual(globalThis.searchTrendWrites,[]);
  event.node.res.emit('finish');await event.pending;
  assert.deepEqual(globalThis.searchTrendWrites,[['cat',['posts',0,'2']]]);
  db.calls=[];
  const next=request(event.node.req.url+'&cursor='+first.meta.next_cursor,42);
  const page=await api.searchEntry(api.search)(next,db);
  assert.equal(page.meta.next_cursor,null);
  assert.deepEqual(page.data.sections.posts.map(p=>p.id),['1']);
  assert.deepEqual(page.data.sections.tags.map(p=>p.id),['cat']);
  assert.deepEqual(db.calls,[]);assert.equal(next.pending,undefined);
});

test('missing history only gates authenticated first pages and owner operations', async () => {
  const db=database();db.ready=()=>{throw Object.assign(Error(),{statusCode:503})};
  for (const [fn,url] of [[api.search,'/search?q=cat'],[api.history,'/history'],[api.removeHistory,'/history?clear=true']]) {
    const event=request(url,2);
    await assert.rejects(api.searchEntry(fn)(event,db),{statusCode:503});
    assert.equal(event.pending,undefined);
  }
  for (const [fn,url] of [[api.search,'/search?q=absent'],[api.suggestions,'/suggest?q=cat'],[api.trending,'/trend']])
    assert.equal((await api.searchEntry(fn)(request(url),db)).code,200);
  for (const fn of [api.history,api.removeHistory])
    await assert.rejects(api.searchEntry(fn)(request('/history'),db),{statusCode:401});
});

test('invalid parameters or foreign cursors cannot write history', async () => {
  const db=database();
  for (const url of ['/history','/history?clear=false','/history?clear=true&q=cat','/history?q=cat&user_id=3'])
    await assert.rejects(api.searchEntry(api.removeHistory)(request(url,2),db),{statusCode:400});
  for (const url of ['/search?q=x&cursor=bad','/search?q=%FF','/search?q=cat&type=channels'])
    await assert.rejects(api.searchEntry(api.search)(request(url,2),db),{statusCode:400});
  assert.deepEqual(db.calls,[]);
});

test('authenticated zero-hit searches persist display spelling, private hits never enter trends', async () => {
  const db=database();
  for (const sources of [[],[{kind:'groups',id:'5',labels:['Café'],anonymous:false}]]) {
    db.sources=sources; db.calls=[];
    const event=request('/search?q=Cafe%CC%81',2);
    await api.searchEntry(api.search)(event,db);
    assert.deepEqual(db.calls,['ready',[2,'café','Café']]);
    assert.equal(event.pending,undefined);
  }
});

test('suggestions deduplicate visible normalized labels and do not write', async () => {
  const db = database();
  db.sources = [
    {kind:'users', id:'1', labels:['catalog','CAT'], anonymous:true},
    {kind:'users', id:'2', labels:['cat','scattered'], anonymous:true}
  ];
  const response = await api.searchEntry(api.suggestions)(request('/suggest?q=Cat'),db);
  assert.deepEqual(response.data.map(item=>item.text), ['CAT','catalog']);
  assert.deepEqual(response.data[0].highlights, [{start:0,end:3}]);
  assert.equal(response.meta, null);
  assert.deepEqual(db.calls, []);
});

test('owner history returns its cursor and both delete selectors pass only the session owner', async () => {
  const db = database();
  const next = ['2026-11-28T12:00:00.123456Z','猫'];
  db.list = () => ({ entries:[{query:'猫',updated_at:next[0]}], next });
  const page = await api.searchEntry(api.history)(request('/history?limit=1',17),db);
  assert.deepEqual(api.historyPosition(Buffer.alloc(32),page.meta.next_cursor,['history','17','','all',1]),next);
  await assert.rejects(api.searchEntry(api.history)(request('/history?limit=1&cursor='+page.meta.next_cursor,18),db),{statusCode:400});
  db.remove = (owner, selector) => { db.calls.push([owner,selector]); return 1; };
  for (const query of ['q=Cat', 'clear=true']) {
    const reply = await api.searchEntry(api.removeHistory)(request('/history?'+query,17),db);
    assert.deepEqual(reply.data,{deleted:1});
    assert.equal(reply.meta,null);
  }
  assert.deepEqual(db.calls,['ready','ready',[17,{term:'cat'}],'ready',[17,{clear:true}]]);
});

test('a failed history commit or incomplete HTTP response cannot emit a public event', async t => {
  globalThis.searchTrendWrites = [];
  t.after(()=>{delete globalThis.searchTrendWrites});
  const db = database();
  const first = request('/search?q=cat',17);
  db.write = () => { throw Error('unavailable'); };
  await assert.rejects(api.searchEntry(api.search)(first,db),{statusCode:503});
  assert.equal(first.pending,undefined);
  const interrupted = request('/search?q=cat');
  await api.searchEntry(api.search)(interrupted,db);
  interrupted.node.res.emit('close');
  await interrupted.pending;
  assert.deepEqual(globalThis.searchTrendWrites,[]);
});

test('optional integration input consumes the frozen three-backend golden cursors',
  {skip:!process.env.NEKO_SEARCH_SCENARIOS}, () => {
    const vectors=JSON.parse(readFileSync(process.env.NEKO_SEARCH_SCENARIOS,'utf8'));
    const key=Buffer.from(Array.from({length:32},(_,index)=>index));
    for (const id of ['cursor-golden-search','cursor-golden-history','cursor-golden-escaped']) {
      const row=vectors.cases.find(c=>c.id===id);
      const [version,...fields]=JSON.parse(row.given.payloadUtf8);
      assert.equal(version,1);
      const position=fields.pop();
      const decode=id==='cursor-golden-history'?api.historyPosition:api.searchPosition;
      assert.deepEqual(decode(key,row.given.token,fields),position);
      assert.deepEqual(position,row.expect.lastKey);
      if (id!=='cursor-golden-escaped') assert.equal(api.encodeCursor(key,fields,position),row.given.token);
    }
});
