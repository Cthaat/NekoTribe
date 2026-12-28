import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { documentVersion } from '../scripts/knowledge-index/group-doc-contract.mjs';
import { capture, localClient } from '../scripts/knowledge-evaluation/capture.mjs';
import { applyReview } from '../scripts/knowledge-evaluation/review.mjs';
import { loadDataset, scoreRun } from '../scripts/knowledge-evaluation/score.mjs';
import { hash, observations, recheckHistory, referenceMapper, snapshot, trial } from '../scripts/knowledge-evaluation/study.mjs';

const read = async path => JSON.parse(await readFile(path,'utf8'));
const dataset = await loadDataset();
const corpus = await read(new URL('../docs/plans/ai-community/experiment/corpus.json',import.meta.url));
const groups = {lab:100,club:200};
const wire = doc => {
  const group_id = groups[doc.group], doc_id = Number(doc.id.slice(1)), revision = doc.revision;
  return {kind:'group_knowledge_doc',group_id,doc_id,revision,
    version:documentVersion(group_id,doc_id,revision,doc.title,doc.content)};
};
const sample = dataset.samples.get('Q01');
const doc = corpus.find(x => x.id==='D01' && x.revision===1);
const ref = wire(doc);
const map = referenceMapper(corpus,groups,{D01:1},sample.permitted);
const trace = {path:'hit',configuration:'f'.repeat(64),retrievalMs:1,viewerId:3,
  groupId:100,candidates:[ref],evidence:[ref]};
const observed = data => observations({...trace,...data},{mode:'index',group:100,viewer:3,map,answer:true,elapsedMs:3});

test('only the actual group, actor, exact revision and ordered index evidence count',()=>{
  assert.deepEqual(observed({}).model,['D01@1']);
  for (const change of [{group_id:200},{doc_id:99},{revision:2},{version:'0'.repeat(64)},{extra:1}]) {
    assert.throws(()=>observed({candidates:[{...ref,...change}]}),/unauthorized/);
  }
  for (const change of [{path:'disabled'},{path:'unavailable'},{path:'error'},{viewerId:4},
    {retrievalMs:5},{evidence:[]},{candidates:[ref,ref]},{candidates:[]}]) {
    assert.throws(()=>observed(change));
  }
  assert.throws(()=>localClient('https://example.org',{}),/loopback/);
});

test('stop before question submission if a non-member is allowed to create the session',async()=>{
  const sample=dataset.samples.get('Q46');
  let calls=0;
  await assert.rejects(trial({sample,call:async()=>{calls++;return {data:{}}}}),/non-member/);
  assert.equal(calls,1);
});

test('a new document with the same title cannot substitute for a revision',async()=>{
  const entry={title:doc.title,content:doc.content,group_id:100,doc_id:2,revision:1};
  await assert.rejects(snapshot(async(_,path)=>path.includes('?')
    ? {data:[entry],meta:{has_next:false}} : {data:entry},groups,[doc],'updated',{D01:1}),/identity/);
});

test('a changed uncited dependency still hides the previous answer',async()=>{
  const cid=randomUUID(), q=randomUUID(), a=randomUUID();
  const row={conversation:cid,outcome:'answer',model:['D01@1','D02@1'],history:['D01@1'],
    receiptDigest:hash([q,a]),answerDigest:hash('old answer')};
  const data=[{message_id:q,role:'user',sequence_no:1,conversation_id:cid,content:sample.question},
    {message_id:a,role:'assistant',sequence_no:2,conversation_id:cid,content:'old answer',citations:[ref]}];
  const run=active=>recheckHistory(async()=>({data}),sample,row,map,new Set(active));
  assert.equal((await run(row.model)).status,'retained');
  await assert.rejects(run(row.history),/retired/);
  data[1].content='资料已变更，历史回答不可用。';
  await assert.rejects(run(row.history),/retired/);
  delete data[1].citations;
  assert.equal((await run(row.history)).status,'hidden');
  await assert.rejects(run(row.model),/unchanged/);
  data[1].message_id=randomUUID();
  await assert.rejects(run(row.history),/identity/);
});

// Synthetic transport only. No target service, model or credentials are contacted.
test('three phases bind 60 private observations to separate human decisions',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'a05-fixture-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const root=join(folder,'recording');
  const dir=join(folder,'trace');
  const env={NEKO_A05_ISOLATED:'1',NEKO_A05_APPROVED:'1',NEKO_A05_TRACE_DIR:dir,
    NEKO_A05_LAB_TOKEN:'lab',NEKO_A05_CLUB_TOKEN:'club',NEKO_A05_MEMBER_TOKEN:'member',NEKO_A05_OUTSIDER_TOKEN:'outsider'};
  const original=[process.env.NEKO_A05_TRACE_DIR,process.env.NEKO_A05_ISOLATED];
  t.after(()=>['NEKO_A05_TRACE_DIR','NEKO_A05_ISOLATED'].forEach((key,i)=>{
    if(original[i]===undefined) delete process.env[key];
    else process.env[key]=original[i];
  }));
  process.env.NEKO_A05_TRACE_DIR=dir;
  process.env.NEKO_A05_ISOLATED='1';
  await import('../scripts/knowledge-evaluation/observe.mjs');
  const config={groups,mode:'lexical',labels:hash('fixture labels'),port:3919,commit:'b'.repeat(40),dataset:dataset.digest,
    model:'fixture',prompt:'fixture',profile:'test'};
  const users={lab:1,club:2,member:3,outsider:4};
  let phase,conversation,user,assistant,question,reads=0,oldAnswer;
  const ok=(data,meta=null)=>Response.json({code:200,data,meta});
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    assert.ok(url.startsWith('http://127.0.0.1:3919/api/v2/'));
    const role=opts.headers.authorization.split(' ')[1];
    const body=opts.body && JSON.parse(opts.body);
    if(url.endsWith('/users/me')) return ok({user_id:users[role]});
    if(url.includes('/knowledge-docs')) {
      const current=corpus.filter(d=>d.group===role && !(phase==='deleted' && d.id==='D01') &&
        (phase==='initial' ? d.revision===1 : !corpus.some(other=>other.id===d.id && other.revision>d.revision)));
      const docs=current.map(d=>({...wire(d),title:d.title,content:d.content}));
      return url.includes('?') ? ok(docs,{has_next:false}) : ok(docs.find(d=>url.endsWith('/'+d.doc_id)));
    }
    if(url.endsWith('/conversations')) {
      if((role==='member'?100:200)!==body.group_id) {
        return Response.json({code:40301,message:'权限不足',data:null},{status:403});
      }
      conversation={...body,conversation_id:randomUUID()};
      return ok(conversation);
    }
    if(phase!=='initial' && oldAnswer && url.includes(oldAnswer[0].conversation_id)) {
      assert.equal(role,'member');
      return ok(oldAnswer);
    }
    const conversation_id=conversation.conversation_id;
    assert.ok(url.includes(conversation_id));
    if(url.endsWith('/messages')) {
      question=body.content;
      user={conversation_id,role:'user',sequence_no:1,message_id:randomUUID()};
      return ok(user);
    }
    if(url.endsWith('/knowledge-generate')) {
      assert.deepEqual(body,{search_phrase:question,expected_sequence:1});
      const refs=question===sample.question ? [ref] : [];
      channel('nekotribe.knowledge.single-turn.v1').publish({
        conversationId:conversation_id,groupId:conversation.group_id,viewerId:users[role],
        candidates:refs,evidence:refs,path:'disabled',retrievalMs:0,profile:'test',revision:1,numbered:true
      });
      assistant=refs.length ? {conversation_id,role:'assistant',sequence_no:2,message_id:randomUUID()} : null;
      return ok({status:assistant?'generated':'insufficient_evidence',message:assistant});
    }
    assert.ok(url.endsWith('/messages?after_sequence=0&limit=50'));
    reads++;
    const rows=[{...user,content:question}];
    if(assistant) {
      rows.push({...assistant,content:'fixture answer',citations:[ref]});
      oldAnswer=[rows[0],{...assistant,content:'资料已变更，历史回答不可用。'}];
    }
    return ok(rows);
  });
  await assert.rejects(capture(config,'initial',root,{...env,NEKO_A05_APPROVED:'0'}),/approved/);
  for (phase of ['initial','updated','deleted']) await capture(config,phase,root,env);
  assert.equal(reads,110);
  for (const step of ['updated','deleted']) {
    const state=await read(join(root,step,'complete.json'));
    assert.deepEqual(state.lifecycle,[{id:'Q01',retired:['D01@1'],status:'hidden'}]);
    assert.deepEqual(state.coverage,step==='updated'
      ? {'D01@1':1,'D04@1':0,'D15@1':0} : {'D01@2':0});
    assert.equal(state.controls,0);
  }
  const raw=await read(join(root,'observed.json'));
  const review=await read(join(root,'review.json'));
  assert.equal(raw.labels,config.labels);
  assert.match(raw.environment,/^[a-f0-9]{64}$/);
  assert.equal(raw.phases.length,3);
  assert.equal(raw.rows.length,60);
  assert.equal(review.rows.length,55);
  assert.doesNotMatch(JSON.stringify(raw),/fixture answer|权限不足|Bearer/);
  assert.throws(()=>applyReview(dataset,raw,review),/unchecked/);
  for(const decision of review.rows) {
    Object.assign(decision,{checked:true,extraDelivery:[],extraHistory:[],pointsCorrect:false});
    for(const item of decision.citations) item.supported=false;
  }
  const clean=applyReview(dataset,raw,review);
  assert.equal(scoreRun(dataset,clean).accessGate,'PASS');
  assert.equal(scoreRun(dataset,clean).byCategory.direct.grounded.numerator,0);
  assert.equal(JSON.stringify(clean).includes('conversation'),false);
  review.rows[0].extraHistory=['unknown-1'];
  assert.equal(scoreRun(dataset,applyReview(dataset,raw,review)).accessGate,'FAIL');
  raw.rows[0].outcome='refuse';
  assert.notEqual(review.observations,hash(raw));
  assert.throws(()=>applyReview(dataset,raw,review),/wrong recording/);
});
