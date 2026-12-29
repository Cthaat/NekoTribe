import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {build} from 'esbuild';

const require=createRequire(import.meta.url);
const stubs={
  '../../utils/v2':'export const v2Execute=(db,...args)=>db.execute(...args),v2One=(db,...args)=>db.one(...args),v2Rows=(db,...args)=>db.rows(...args);',
  '../../database/readiness':'export const requireFeatureSchema=db=>db.ready();',
  './direct-media-links':'export const referencedByDirectMessage=async()=>false;',
  '~/server/storage':'export const buildPublicUrlForKey=k=>"/storage/"+k,managedPublicUrlToStorageKey=u=>u.startsWith("/storage/")?u.slice(9):null;',
  '../../storage/ordinary-delete-guard':'export const binding=()=>state().binding, reserveObject=(...args)=>state().reserve(...args), deleteIfOwned=(...args)=>state().remove(...args),identity=(k,t,v)=>({identity_kind:t,identity_value:v}),unavailable=()=>Object.assign(new Error("unavailable"),{statusCode:503});const state=()=>globalThis.__ordinaryOutbox;'
};
const compiled=await build({entryPoints:['server/services/v2/media-delete-outbox.ts'],bundle:true,write:false,
  platform:'node',format:'cjs',packages:'external',plugins:[{name:'guard-and-oracle',setup(builder){
    builder.onResolve({filter:/.*/},args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:'stub'}:undefined);
    builder.onLoad({filter:/.*/,namespace:'stub'},args=>({contents:stubs[args.path],loader:'js'}));
  }}]});
const mod={exports:{}};
new Function('module','exports','require',compiled.outputFiles[0].text)(mod,mod.exports,require);
const {enqueueOrdinaryDelete,recoverOrdinaryDeletes,ordinaryDeleteBacklog}=mod.exports;
const original='posts/images/42/2026/11/123e4567-e89b-42d3-a456-426614174000.png';
const row={STORAGE_KEY:original,PUBLIC_URL:'/storage/'+original,ACCESS_SCOPE:'public'};

function fixture() {
  const matches=(sql,b,r)=>{
    assert.match(sql,/store_kind=:store_kind AND store_id=:store_id AND/);
    return r.STORE_KIND===b.store_kind && r.STORE_ID===b.store_id;
  };
  const due=r=>r.STATE==='pending' || (r.STATE==='claimed' && r.expired);
  const db={
    binding:{store_kind:'local',store_id:'volume-1'}, asset:true, reference:false,
    catalog:true, pending:[], intents:[], calls:[], nextResult:'done',
    async ready(){if(!this.catalog) throw Error();},
    async reserve(t){this.calls.push(['prove',t.object_key]);return {identity_kind:'fenced-sha256',identity_value:'0'.repeat(64)};},
    async remove(t,p,epoch){this.calls.push(['remove',t.object_key,epoch]);return this.nextResult;},
    async execute(sql,b,commit=true){
      if(sql.startsWith('INSERT')){
        assert.equal(commit,false);
        this.pending.push({MEDIA_ID:b.media_id,OWNER_ID:b.owner_id,OBJECT_ROLE:b.object_role,OBJECT_KEY:b.object_key,
          STORE_KIND:b.store_kind,STORE_ID:b.store_id,IDENTITY_KIND:b.identity_kind,IDENTITY_VALUE:b.identity_value,STATE:'pending',LEASE_EPOCH:0});
        return 1;
      }
      const r=this.intents.find(v=>v.OBJECT_ROLE===b.role && v.MEDIA_ID===b.media);
      if(!r || !matches(sql,b,r)) return 0;
      if(sql.includes("SET state='claimed'")){
        assert.match(sql,/lease_until<=SYS_EXTRACT_UTC/);
        if(!due(r) || r.LEASE_EPOCH!==b.previous) return 0;
        Object.assign(r,{STATE:'claimed',LEASE_EPOCH:b.epoch,expired:false}); return 1;
      }
      assert.match(sql,/lease_epoch=:epoch AND lease_until>/);
      if(r.LEASE_EPOCH!==b.epoch || r.STATE!=='claimed') return 0;
      r.STATE=b.outcome; return 1;
    },
    async rows(sql,b){
      assert.match(sql,/lease_until<=SYS_EXTRACT_UTC/);
      return this.intents.filter(r=>matches(sql,b,r) && due(r) && (b.media===undefined || b.media===r.MEDIA_ID))
        .slice(0,50).map(r=>({...r}));
    },
    async one(sql,b){
      if(sql.includes('SELECT * FROM n_media_delete_outbox')) return this.intents.find(r=>matches(sql,b,r) &&
        r.MEDIA_ID===b.media && r.OBJECT_ROLE===b.role && r.LEASE_EPOCH===b.epoch);
      const liveBusinessRow=sql.includes('WHERE media_id=:media OR (') && this.asset;
      return liveBusinessRow || this.reference ? {present:1} : null;
    },
    commit(){this.intents.push(...this.pending);this.pending=[];this.asset=false;}
  };
  globalThis.__ordinaryOutbox=db;
  return db;
}

test('readiness and failed transaction grant no committed cleanup',async()=>{
  const db=fixture();
  db.catalog=false;
  await assert.rejects(enqueueOrdinaryDelete(db,row,42,9),{statusCode:503});
  assert.deepEqual(db.calls,[]);
  db.catalog=true;
  await enqueueOrdinaryDelete(db,row,42,9);
  db.pending=[]; // rollback, including the business delete
  await recoverOrdinaryDeletes(db);
  assert.equal(db.asset,true);
  assert.deepEqual(db.calls,[['prove',original]]);
});

test('committed intent survives retry, binds store and holds shared references',async()=>{
  for(const guard of ['transient','binding','reference']){
    const db=fixture();
    await enqueueOrdinaryDelete(db,row,42,9);
    db.commit();
    if(guard==='binding') db.binding.store_id='volume-2';
    if(guard==='reference') db.reference=true;
    if(guard==='transient') db.nextResult='pending';
    await recoverOrdinaryDeletes(db);
    if(guard==='transient'){
      assert.equal(db.intents[0].STATE,'pending');
      db.nextResult='done'; // peer obtains binding-specific evidence of absence
      await recoverOrdinaryDeletes(db);
      assert.equal(db.intents[0].STATE,'done');
      assert.equal(db.intents[0].LEASE_EPOCH,2);
    } else {
      assert.equal(db.intents[0].STATE,guard==='binding'?'pending':'held');
      assert.equal(db.calls.some(c=>c[0]==='remove'),false);
    }
  }
});

test('only the matching store takes over expired leases even with a full foreign batch',async()=>{
  const db=fixture();
  await enqueueOrdinaryDelete(db,row,42,9);
  db.commit();
  const own=db.intents[0];
  Object.assign(own,{STATE:'claimed',LEASE_EPOCH:4,expired:true});
  const foreign=Array.from({length:50},(_,i)=>({...own,MEDIA_ID:i+10,
    ...(i%2 ? {STORE_KIND:'s3'} : {STORE_ID:'volume-2'})}));
  db.intents.unshift(...foreign);
  const active={...own,MEDIA_ID:60,expired:false};
  db.intents.push(active);
  await recoverOrdinaryDeletes(db);
  assert.deepEqual(db.calls.filter(([op])=>op==='remove'),[['remove',original,5]]);
  assert.equal(own.STATE,'done');
  assert.ok([...foreign,active].every(r=>r.STATE==='claimed' && r.LEASE_EPOCH===4));
  db.binding.store_id='volume-2';
  await recoverOrdinaryDeletes(db,10);
  assert.equal(foreign[0].STATE,'done');
  assert.equal(foreign[0].LEASE_EPOCH,5);
  assert.equal(foreign[2].LEASE_EPOCH,4);
});

test('a store change between scan and claim cannot consume the old candidate',async()=>{
  const db=fixture();
  await enqueueOrdinaryDelete(db,row,42,9);
  db.commit();
  const scan=db.rows.bind(db);
  db.rows=async(...args)=>{
    const rows=await scan(...args);
    db.intents[0].STORE_ID='volume-2';
    return rows;
  };
  await recoverOrdinaryDeletes(db,9);
  assert.equal(db.intents[0].LEASE_EPOCH,0);
  assert.equal(db.intents[0].STATE,'pending');
  assert.deepEqual(db.calls,[['prove',original]]);
});

test('an obsolete acknowledgement cannot finish a newer claim',async()=>{
  const db=fixture();
  await enqueueOrdinaryDelete(db,row,42,9);
  db.commit();
  db.remove=async()=>{db.intents[0].LEASE_EPOCH++;return 'done';};
  await recoverOrdinaryDeletes(db);
  assert.equal(db.intents[0].STATE,'claimed');
});

test('historical CDN thumbnail needs its own ownership proof before any insert',async()=>{
  const thumb=original+'.thumb.jpg';
  const historicalUrl='https://old-cdn.example.test/uploads/'+thumb;
  const asset={...row,THUMBNAIL_URL:historicalUrl+'?retired=1#old'};
  for (const proven of [false,true]) {
    const db=fixture();
    const reserve=db.reserve.bind(db);
    db.reserve=async(tuple,hint)=>{
      if (tuple.object_role==='thumb') {
        assert.equal(hint,historicalUrl);
        assert.equal(tuple.object_key,thumb);
        assert.equal(tuple.owner_id,42);
        if (!proven) throw Error('historical binding unknown');
      }
      return reserve(tuple);
    };
    if (proven) {
      assert.equal(await enqueueOrdinaryDelete(db,asset,42,9),'queued');
      assert.deepEqual(db.pending.map(intent=>intent.OBJECT_KEY),[original,thumb]);
    } else {
      await assert.rejects(enqueueOrdinaryDelete(db,asset,42,9),{statusCode:503});
      await recoverOrdinaryDeletes(db);
      assert.ok(db.asset);
      assert.deepEqual(db.pending,[]);
      assert.equal(db.calls.some(([operation])=>operation==='remove'),false);
    }
  }
});

test('an unrelated external thumbnail produces no deletion intent',async()=>{
  const db=fixture();
  await enqueueOrdinaryDelete(db,{...row,THUMBNAIL_URL:'https://external.example.test/images/thumbnail.png'},42,9);
  assert.deepEqual(db.pending.map(intent=>intent.OBJECT_KEY),[original]);
});

test('same keys on a historical origin deduplicate only after independent matching proofs',async()=>{
  const historicalUrl='https://old-cdn.example.test/upload/'+original;
  const asset={...row,THUMBNAIL_URL:historicalUrl};
  for (const proof of ['unknown-binding','different-generation','same-generation']) {
    const db=fixture();
    const reserve=db.reserve.bind(db);
    const proofs=[];
    db.reserve=async(tuple,hint)=>{
      proofs.push([tuple.object_role,tuple.object_key,hint]);
      if (tuple.object_role==='thumb' && proof==='unknown-binding') throw Error('historical binding unknown');
      const result=await reserve(tuple);
      return tuple.object_role==='thumb' && proof==='different-generation'
        ? {...result,identity_value:'1'.repeat(64)} : result;
    };
    if (proof==='same-generation') {
      assert.equal(await enqueueOrdinaryDelete(db,asset,42,9),'queued');
      assert.deepEqual(db.pending.map(intent=>[intent.OBJECT_ROLE,intent.OBJECT_KEY]),[['original',original]]);
    } else {
      await assert.rejects(enqueueOrdinaryDelete(db,asset,42,9),{statusCode:503});
      await recoverOrdinaryDeletes(db);
      assert.ok(db.asset);
      assert.deepEqual(db.pending,[]);
      assert.equal(db.calls.some(([operation])=>operation==='remove'),false);
    }
    assert.deepEqual(proofs,[['original',original,undefined],['thumb',original,historicalUrl]]);
  }
});

test('maintenance counts pending, claimed and held objects separately',async()=>{
  const db=fixture();
  db.rows=async sql=>{
    assert.match(sql,/GROUP BY state/);
    return [{STATE:'held',OBJECT_COUNT:2},{STATE:'pending',OBJECT_COUNT:3}];
  };
  assert.deepEqual(await ordinaryDeleteBacklog(db),{pending:3,claimed:0,held:2});
});
