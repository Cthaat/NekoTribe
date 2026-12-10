import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchModule } from './helpers/global-search.mjs';

const store = await searchModule(`
  export * from './server/services/v2/global-search/history';
  export * from './server/services/v2/global-search/trending';
`, { './sources': 'export async function* visibleSources(c,v,k,opts){yield* c.visible(v,k,opts.ids)}' });

test('history retries the owner/term unique-key race and only commits a completed write', async () => {
  const calls = [];
  const db = { async write(sql,binds,auto) {
    calls.push(sql.trim().split(' ')[0]);
    assert.deepEqual(binds,{owner:42,term:'cat',display:'CAT'});
    assert.equal(auto,false);
    if (calls.length === 1) return 0;
    if (calls.length === 2) throw Object.assign(Error(),{errorNum:1});
    return 1;
  }, async commit(){calls.push('commit')} };
  await store.recordHistory(db,42,'cat','CAT');
  assert.deepEqual(calls,['UPDATE','INSERT','UPDATE','commit']);
});

test('missing storage fails closed without DDL or writes', async () => {
  const db = {rows(sql){assert.match(sql,/^SELECT /);return []}};
  await assert.rejects(store.requireHistory(db),{statusCode:503});
});

test('deletion is scoped to the authenticated owner and returns actual affected rows', async () => {
  const db = {write(sql,binds) {
    assert.match(sql,/user_id = :owner/);
    assert.equal(binds.owner,17);
    if ('term' in binds) {assert.equal(binds.term,'café');assert.match(sql,/normalized_query = :term/);return 0}
    return 2;
  }};
  assert.equal(await store.deleteHistory(db,17,{term:'café'}),0);
  assert.equal(await store.deleteHistory(db,17,{clear:true}),2);
});

test('shared Redis events use Redis milliseconds and revalidate each source before counting', async t => {
  const calls = [];
  const redis = {time:async()=>['1800000000','000999'],zadd:async(...args)=>calls.push(args),
    zremrangebyscore:async()=>{},zrangebyscore:async(key,min,max)=>{
      assert.equal(key,'neko:v2:search:trending:1');
      assert.equal(min,'('+ (max-86400000));
      return calls.map(c=>c[3]);
    }};
  globalThis.searchFixtureRedis=redis;
  t.after(()=>{delete globalThis.searchFixtureRedis});
  await store.writeTrend('cat',['posts',0,'2']);
  await store.writeTrend('cat',['posts',0,'2']);
  assert.equal(calls[0][1],'NX');assert.equal(calls[0][2],1800000000000);
  assert.notEqual(calls[0][3],calls[1][3]);
  assert.deepEqual(JSON.parse(calls[0][3]).slice(1),['cat','posts','2']);
  const db={visible:(v,kind,ids)=>ids.map(id=>({kind,id,anonymous:true,labels:['Cat']}))};
  assert.deepEqual(await store.readTrends(db,null,'24h',20),[{term:'cat',count:2}]);
  db.visible=()=>[];
  assert.deepEqual(await store.readTrends(db,42,'24h',20),[]);
  delete globalThis.searchFixtureRedis;
  await assert.rejects(store.readTrends(db,42,'7d',20),{statusCode:503});
  await store.writeTrend('cat',['posts',0,'2']);
});
