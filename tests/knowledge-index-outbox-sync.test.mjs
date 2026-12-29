import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { documentEmbeddingFingerprint, profileFingerprint, verificationText } from '../scripts/knowledge-index/config.mjs';
import { documentCapability, documentKind, documentVersion } from '../scripts/knowledge-index/group-doc-contract.mjs';
import { createOutboxWorker, oracleOutboxStore, runOutboxCli } from '../scripts/knowledge-index/outbox-sync.mjs';
import { indexStore } from '../scripts/knowledge-index/qdrant.mjs';

const hash = value=>createHash('sha256').update(value).digest('hex');
const profile = {version:1,collection:'neko_group_doc_test',adapter:'ollama',baseUrl:'http://embedding.invalid',
  model:'fixture',modelRevision:'v1',dimensions:2,keyEnv:null,scope:'group-document'};
const markerId = '00000000-0000-4000-8000-000000000000';
const category = 'group-knowledge-document';
const source = {revision:2,title:'群文档',content:'private text'};
const reference = (group,id,row=source)=>({group_id:group,doc_id:id,revision:row.revision,
  version:documentVersion(group,id,row.revision,row.title,row.content),scope:profile.scope,
  kind:documentKind,capability:documentCapability,chunk:0});

// Exercise the actual Store SQL with a deterministic clock, adapting Oracle date/limit syntax only.
function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE n_groups(group_id INTEGER,is_active INTEGER,is_deleted INTEGER);"+
    "INSERT INTO n_groups VALUES(12,1,0),(13,1,0);"+
    "CREATE TABLE n_group_knowledge_docs(group_id INTEGER,doc_id INTEGER,revision INTEGER,title TEXT,content TEXT,PRIMARY KEY(group_id,doc_id));"+
    "CREATE TABLE n_knowledge_index_outbox(event_id TEXT PRIMARY KEY,group_id INTEGER,doc_id INTEGER,revision INTEGER,"+
    "op TEXT,version_digest TEXT,status TEXT,attempt_count INTEGER,next_attempt_at INTEGER,lease_until INTEGER,"+
    "last_error_code TEXT,created_at INTEGER,updated_at INTEGER)");
  const state = {now:1000,closed:0};
  db.function('utc_ms',()=>state.now);
  const store = oracleOutboxStore({
    async execute(sql,binds) {
      const query = sql.replaceAll('SYS_EXTRACT_UTC(SYSTIMESTAMP)','utc_ms()')
        .replaceAll(/NUMTODSINTERVAL\((:\w+)\/1000,'SECOND'\)/g,'$1')
        .replace("TO_CHAR(lease_until,'YYYYMMDDHH24MISSFF9')",'lease_until')
        .replace(/FETCH FIRST (\d+) ROWS ONLY/,'LIMIT $1')
        .replace(/\(EXTRACT\(DAY FROM age\)[^]*? AS lag_ms/,'age AS lag_ms');
      const statement = db.prepare(query);
      if (query.startsWith('UPDATE')) return {rowsAffected:statement.run(binds).changes};
      return {rows:statement.all(binds).map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k.toUpperCase(),v])))};
    },
    async commit() {},async rollback() {},async close() { state.closed++; },
  },{});
  function put(id=1,row=source,group=12) {
    db.prepare('INSERT OR REPLACE INTO n_group_knowledge_docs VALUES(?,?,?,?,?)')
      .run(group,id,row.revision,row.title,row.content);
  }
  function enqueue(event='1',id=1,row=source,op='upsert',group=12) {
    db.prepare("INSERT INTO n_knowledge_index_outbox VALUES(?,?,?,?,?,?,'pending',0,?,NULL,NULL,?,?)")
      .run(event,group,id,row.revision,op,reference(group,id,row).version,state.now,state.now,state.now);
  }
  const get = (id='1')=>db.prepare('SELECT * FROM n_knowledge_index_outbox WHERE event_id=?').get(id);
  return {state,store,put,enqueue,get};
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'outbox-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const config = JSON.stringify(JSON.parse(await readFile(new URL(
    '../specifications/scenarios/ai-model-config.json',import.meta.url),'utf8')).cases[0].config);
  const generation = {bindingId:'test',approvalGeneration:'v1',purpose:'knowledge_answer',
    dataCategories:[category],groupIds:[12],profile:'small',configSha256:hash(config)};
  const embedding = {bindingId:'test',approvalGeneration:'v1',purpose:'knowledge_index_embedding',
    dataCategory:category,groupIds:[12],embeddingFingerprint:documentEmbeddingFingerprint(profile)};
  const generationPath = join(directory,'generation.json'),embeddingPath = join(directory,'embedding.json');
  const active = join(directory,'active.json');
  await writeFile(active,JSON.stringify(profile));
  await writeFile(generationPath,JSON.stringify(generation));
  await writeFile(embeddingPath,JSON.stringify(embedding));
  for (const [key,value] of Object.entries({
    AI_MODEL_CONFIG_FILE:'',AI_MODEL_CONFIG_JSON:config,AI_INDEX_QDRANT_URL:'http://qdrant.invalid',AI_INDEX_QDRANT_KEY:'fixture',
    AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE:active,AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE:generationPath,
    AI_B23_KNOWLEDGE_DOC_EMBEDDING_APPROVAL_FILE:embeddingPath,
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(()=>{ if (old===undefined) delete process.env[key]; else process.env[key]=old; });
  }
  const marker = {id:markerId,vector:[1,0],payload:{fingerprint:profileFingerprint(profile),
    points:0,approval:hash(JSON.stringify(embedding))}};
  const points = new Map([[markerId,marker]]);
  const calls = [],inputs = [];
  const hooks = {};
  t.mock.method(globalThis,'fetch',async (url,{body,method})=>{
    const input = JSON.parse(body);
    const operation = url===profile.baseUrl+'/api/embed' ? 'embed'
      : url.replace('http://qdrant.invalid/collections/'+profile.collection+'/points','');
    calls.push(operation);
    await hooks[operation]?.();
    const send = result=>Response.json({status:'ok',result});
    if (operation==='embed') {
      inputs.push(input.input);
      return Response.json({model:profile.model,embeddings:input.input.map((_,i)=>i ? [0,1] : [1,0])});
    }
    if (operation==='' && method==='POST') return send([points.get(markerId)]);
    if (operation==='/count') return send({count:points.size});
    if (operation==='?wait=true') {
      for (const point of input.points) points.set(point.id,point);
      return send({status:'completed'});
    }
    const matched = [...points.values()].filter(point=>input.filter.must.every(({key,match,range})=>
      range ? point.payload[key]<=range.lte : point.payload[key]===match.value) &&
      !input.filter.must_not?.some(rule=>rule.has_id.includes(point.id)));
    if (operation==='/scroll') return send({points:matched,next_page_offset:null});
    if (operation==='/delete?wait=true') {
      for (const {id} of matched) points.delete(id);
      return send({status:'completed'});
    }
    if (operation==='/query') return send({points:matched});
    throw Error('Unexpected request');
  });
  const data = database(t);
  const worker = options=>createOutboxWorker({store:data.store,...options});
  const cli = (args,options={})=>runOutboxCli(args,{openStore:async()=>data.store,output:()=>{},...options});
  return {...data,worker,cli,points,calls,inputs,hooks,generationPath,generation,embeddingPath,embedding,marker};
}

test('racing claims are exclusive, expired leases can be reclaimed and stale settlement is fenced',async t=>{
  const {store,state,enqueue,get} = database(t);
  enqueue();
  const claims = (await Promise.all([store.claim(100),store.claim(100)])).filter(Boolean);
  assert.equal(claims.length,1);
  state.now+=100;
  assert.deepEqual(await store.stats(),{backlog:1,lagMs:100,dead:0});
  const second = await store.claim(100);
  assert.equal(second.attempt_count,2);
  assert.equal(await store.owns(claims[0]),false);
  assert.equal(await store.finish(claims[0],{status:'done',delayMs:0,errorCode:null}),false);
  assert.equal(get().status,'claimed');
  assert.equal(await store.owns(second),true);
});

test('once is bounded, uses A05 probe, Unicode chunks, payload and readable marker',async t=>{
  const {put,enqueue,get,cli,state,points,inputs} = await fixture(t);
  const row = {...source,content:'📚'.repeat(5200)};
  put(1,row); enqueue('1',1,row); enqueue('2',1,row);
  const logs = [];
  await cli(['--once'],{batchSize:1,output:line=>logs.push(JSON.parse(line))});
  assert.equal(state.closed,1);
  assert.equal(get().status,'done');
  assert.equal(get('2').status,'pending');
  assert.equal(logs[0].counts.upserted,1);
  assert.equal(logs[0].stats.backlog,1);
  assert.deepEqual(inputs.map(batch=>batch.length),[8,2]);
  for (const batch of inputs) assert.equal(batch[0],verificationText);
  assert.equal(inputs[0][1],source.title+'\n'+'📚'.repeat(764));
  assert.equal(inputs[0][2],'📚'.repeat(768));
  const index = indexStore(profile);
  assert.equal((await index.readEmbeddingMarker()).points,8);
  assert.ok(await index.hasExpectedPoints(8));
  assert.equal((await index.searchDocuments([0,1],1,undefined,12))[0].version,reference(12,1,row).version);
  const payloads = [...points.values()].slice(1).map(p=>p.payload);
  assert.deepEqual(payloads,Array.from({length:8},(_,chunk)=>({...reference(12,1,row),chunk})));
});

test('stale, missing, resurrected and inconsistent events never replace live points',async t=>{
  const {put,enqueue,worker,get,calls} = await fixture(t);
  put();
  enqueue('1',1,{...source,revision:1});
  enqueue('2',2);
  enqueue('3',1,source,'delete');
  enqueue('4',1,{...source,title:'different'});
  enqueue('5',1,{...source,revision:3});
  const {counts} = await worker().once();
  assert.equal(counts.skipped,3);
  for (const id of ['1','2','3']) assert.equal(get(id).status,'done');
  assert.equal(get('4').last_error_code,'VERSION_MISMATCH');
  assert.equal(get('5').last_error_code,'SOURCE_BEHIND');
  assert.deepEqual(calls,[]);
});

test('delete cleans every chunk only for the absent (group,doc), with no embedding',async t=>{
  const {points,enqueue,worker,get,inputs} = await fixture(t);
  for (const [id,g,d] of [['a',12,1],['b',12,1],['c',12,2],['d',13,1]]) {
    points.set(id,{id,payload:reference(g,d)});
  }
  enqueue('1',1,source,'delete');
  assert.equal((await worker().once()).counts.deleted,1);
  assert.equal(get().status,'done');
  assert.deepEqual([...points.keys()],[markerId,'c','d']);
  assert.equal(points.get(markerId).payload.points,2);
  assert.deepEqual(inputs,[]);
});

test('unapproved upsert, delete and rebuild make zero external calls',async t=>{
  const {enqueue,put,worker,calls,get,cli} = await fixture(t);
  put(1,source,13);
  enqueue('1',1,source,'upsert',13); enqueue('2',2,source,'delete',13);
  assert.equal((await worker().once()).counts.dead,2);
  assert.equal(get().last_error_code,'DOCUMENT_INDEX_UNAPPROVED');
  await assert.rejects(cli(['rebuild','--group','13']),/DOCUMENT_INDEX_UNAPPROVED/);
  assert.deepEqual(calls,[]);
});

test('rejects malformed, duplicated, unbound and wrong-purpose approvals before client creation',async t=>{
  const {generation,generationPath,embedding,embeddingPath,worker,calls} = await fixture(t);
  const json = JSON.stringify(generation);
  for (const raw of ['{',json.replace('{','{"groupIds":[13],'),JSON.stringify({...generation,groupIds:[12,12]}),
    JSON.stringify({...generation,purpose:'other'}),JSON.stringify({...generation,dataCategories:['group-post']}),
    JSON.stringify({...generation,configSha256:'a'.repeat(64)}),JSON.stringify({...generation,profile:'missing'})]) {
    await writeFile(generationPath,raw);
    await assert.rejects(worker().rebuild(12),/DOCUMENT_INDEX_UNAPPROVED/);
  }
  await writeFile(generationPath,json);
  await writeFile(embeddingPath,JSON.stringify({...embedding,groupIds:[13]}));
  await assert.rejects(worker().rebuild(12),/DOCUMENT_INDEX_UNAPPROVED/);
  assert.deepEqual(calls,[]);
});

for (const change of ['approval','revision','lease']) {
  test('rechecks '+change+' after embedding before any mutation',async t=>{
    const {put,enqueue,worker,hooks,state,get,calls,generationPath} = await fixture(t);
    put(); enqueue();
    hooks.embed = async ()=>{
      if (change==='approval') await writeFile(generationPath,'{}');
      if (change==='revision') put(1,{...source,revision:3});
      if (change==='lease') state.now+=600000;
    };
    await worker({batchSize:1}).once();
    assert.deepEqual(calls,['','embed']);
    assert.equal(get().status,{approval:'dead',revision:'done',lease:'claimed'}[change]);
  });
}

test('a revision committed during PUT retracts only the superseded version and repairs the marker',async t=>{
  const {put,enqueue,worker,hooks,get,points} = await fixture(t);
  put(); enqueue();
  hooks['?wait=true'] = ()=>{
    const newer = {...source,revision:3};
    put(1,newer);
    points.set('new',{id:'new',payload:reference(12,1,newer)});
    delete hooks['?wait=true'];
  };
  assert.equal((await worker().once()).counts.skipped,1);
  assert.equal(get().status,'done');
  assert.deepEqual([...points.keys()],[markerId,'new']);
  assert.equal(points.get(markerId).payload.points,1);
});

test('marker approval drift blocks embedding and a probe mismatch blocks writes',async t=>{
  const {put,enqueue,worker,marker,calls,get} = await fixture(t);
  put(); enqueue();
  const digest = marker.payload.approval;
  marker.payload.approval = 'a'.repeat(64);
  await worker().once();
  assert.equal(get().last_error_code,'INDEX_APPROVAL_MISMATCH');
  assert.deepEqual(calls,['']);
  marker.payload.approval = digest;
  marker.vector = [0,1];
  await worker().replayDead('1');
  await worker().once();
  assert.equal(get().last_error_code,'EMBEDDING_FAILED');
  assert.deepEqual(calls,['','','embed']);
});

for (const operation of ['embed','/delete?wait=true']) {
  test(operation+' failure uses bounded backoff, safe metrics, dead-letter replay and idempotent writes',async t=>{
    const {enqueue,put,worker,cli,get,hooks,state,points} = await fixture(t);
    put(); enqueue('evt-1');
    hooks[operation] = ()=>{ throw Error('private text + secret'); };
    for (const delay of [1000,2000,4000,8000]) {
      const result = await worker().once();
      assert.equal(result.counts.retried,1);
      assert.equal(get('evt-1').next_attempt_at,state.now+delay);
      assert.equal(get('evt-1').last_error_code,operation==='embed' ? 'EMBEDDING_FAILED' : 'QDRANT_FAILED');
      assert.equal((await worker().once()).counts.claimed,0);
      state.now+=delay;
      assert.equal((await worker({batchSize:1}).replayDead('evt-1')),false);
    }
    const result = await worker().once();
    assert.equal(get('evt-1').status,'dead');
    assert.equal(get('evt-1').attempt_count,5);
    assert.doesNotMatch(JSON.stringify(result),/private text|secret/);
    assert.equal(result.prometheus,'knowledge_index_outbox_backlog 0\nknowledge_index_sync_lag_ms 0\nknowledge_index_outbox_dead_total 1\n');
    delete hooks[operation];
    await cli(['replay-dead','--event-id','evt-1']);
    assert.equal(get('evt-1').attempt_count,0);
    assert.equal(get('evt-1').last_error_code,null);
    assert.equal((await worker().once()).counts.upserted,1);
    assert.equal(points.size,2);
    await assert.rejects(cli(['replay-dead','--event-id','evt-1']),/NOT_DEAD/);
  });
}

test('rebuild replaces old chunks, removes orphans and preserves unrelated groups on repetition',async t=>{
  const {put,points,worker,cli} = await fixture(t);
  put(1); put(9); put(2,source,13);
  for (const [id,g,d] of [['old',12,1],['gone',12,3],['other',13,2]]) points.set(id,{id,payload:reference(g,d)});
  assert.deepEqual(await worker().rebuild(12),{upserted:2,deleted:1});
  assert.equal(points.size,4);
  assert.ok(points.has('other'));
  const ids = [...points.keys()];
  await cli(['rebuild','--group','12']);
  assert.deepEqual([...points.keys()],ids);
  assert.equal(points.get(markerId).payload.points,3);
});

test('empty group rebuild repairs an interrupted count without embedding',async t=>{
  const {marker,worker,points,inputs} = await fixture(t);
  marker.payload.points = 1;
  assert.deepEqual(await worker().rebuild(12),{upserted:0,deleted:0});
  assert.equal(points.get(markerId).payload.points,0);
  assert.deepEqual(inputs,[]);
});

test('disabled and malformed commands do not open a store',async ()=>{
  const options = {openStore:()=>assert.fail('unexpected open')};
  await runOutboxCli([],options);
  for (const args of [['--once','--daemon'],['rebuild','--group','0'],['replay-dead','--event-id','*']]) {
    await assert.rejects(runOutboxCli(args,options),/INVALID_ARGUMENTS/);
  }
});

for (const name of ['SIGTERM','SIGINT']) {
  test('daemon drains the active claim on '+name+' and leaves the next event pending',async t=>{
    const {cli,put,enqueue,hooks,state,get} = await fixture(t);
    const signals = new EventEmitter();
    put(); enqueue(); enqueue('2');
    hooks.embed = ()=>signals.emit(name);
    await cli(['--daemon'],{signals,pollMs:1});
    assert.equal(get().status,'done');
    assert.equal(get('2').status,'pending');
    assert.equal(state.closed,1);
    assert.equal(signals.listenerCount('SIGTERM')+signals.listenerCount('SIGINT'),0);
  });
}
