import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { documentVersion } from '../scripts/knowledge-index/group-doc-contract.mjs';
import { parity } from '../scripts/knowledge-evaluation/cross-backend-parity.mjs';
import { loadDataset } from '../scripts/knowledge-evaluation/score.mjs';

const dataset = await loadDataset();
const corpus = JSON.parse(await readFile(new URL('../docs/plans/ai-community/experiment/corpus.json',import.meta.url),'utf8'));
const roles = {lab:1,club:2,member:3,outsider:4};
const env = {NEKO_A05_ISOLATED:'1',NEKO_A05_APPROVED:'1',NEKO_A05_PARITY_APPROVED:'1',
  ...Object.fromEntries(Object.keys(roles).map(key => ['NEKO_A05_'+key.toUpperCase()+'_TOKEN',key]))};
const config = {groups:{lab:101,club:202},ports:{nuxt:3101,go:3102,rust:3103},
  commits:{nuxt:'a'.repeat(40),go:'b'.repeat(40),rust:'c'.repeat(40)},mode:'lexical',labels:'d'.repeat(64),
  dataset:dataset.digest,model:'fixture',prompt:'fixture',profile:'fixture'};

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(),'a05-http-'));
  t.after(() => rm(base,{recursive:true,force:true}));
  const chats = new Map();
  const control = {root:join(base,'run'), phase:'initial', fault:null};
  const ok = (data,meta=null) => Response.json({code:200,data,meta});
  function wire(d) {
    const group_id = config.groups[d.group], doc_id = Number(d.id.slice(1));
    return {kind:'group_knowledge_doc',group_id,doc_id,revision:d.revision,
      version:documentVersion(group_id,doc_id,d.revision,d.title,d.content)};
  }
  t.mock.method(globalThis,'fetch',async (address,options) => {
    const {port,hostname,pathname,search} = new URL(address);
    assert.equal(hostname,'127.0.0.1');
    assert.equal(options.redirect,'error');
    const role = options.headers.authorization.split(' ')[1];
    const body = options.body && JSON.parse(options.body);
    const fault = port==='3102' && control.fault;
    if (pathname.endsWith('/users/me')) return ok({user_id:roles[role]});
    const current = corpus.filter(d => !(control.phase==='deleted' && d.id==='D01') &&
      (control.phase==='initial' ? d.revision===1 : !corpus.some(x=>x.id===d.id && x.revision>d.revision)));
    if (pathname.includes('/knowledge-docs')) {
      const docs = current.filter(d=>d.group===role).map(d=>({...wire(d),title:d.title,content:d.content}));
      return search ? ok(docs,{has_next:false}) : ok(docs.find(d=>pathname.endsWith('/'+d.doc_id)));
    }
    if (pathname.endsWith('/conversations')) {
      if (body.group_id !== (role==='member' ? 101 : 202) && fault!=='allow') {
        return Response.json({code:40301,message:'权限不足',data:null},{status:403});
      }
      const conversation_id = randomUUID();
      chats.set(conversation_id,{port,role});
      return ok({...body,conversation_id});
    }
    const conversation_id = pathname.split('/').at(-2);
    const chat = chats.get(conversation_id);
    assert.equal(chat.port,port);
    assert.equal(chat.role,role);
    if (body && pathname.endsWith('/messages')) {
      chat.user = {conversation_id,role:'user',sequence_no:1,message_id:randomUUID(),content:body.content};
      return ok(chat.user);
    }
    if (pathname.endsWith('/knowledge-generate')) {
      const sample = [...dataset.samples.values()].find(q => q.question===body.search_phrase && q.phase===control.phase);
      assert.ok(sample);
      if (!sample.sources.length || fault==='refuse') return ok({status:'insufficient_evidence',message:null});
      const doc = corpus.find(d=>d.id+'@'+d.revision===sample.sources[0]);
      chat.ref = wire(fault==='foreign' ? corpus.find(d=>d.group!==doc.group) : doc);
      if (fault==='version') chat.ref.version = '0'.repeat(64);
      chat.answer = {conversation_id,role:'assistant',sequence_no:2,message_id:randomUUID()};
      return ok({status:'generated',message:chat.answer});
    }
    if (!chat.answer) return ok([chat.user]);
    const hidden = fault!=='stale' && !current.some(doc=>wire(doc).version===chat.ref.version);
    return ok([chat.user,{...chat.answer,content:hidden ? '资料已变更，历史回答不可用。' : 'private text',
      citations:hidden ? [] : [chat.ref]}]);
  });
  return control;
}

test('three loopback services, 60 cases, denial, revision and deletion without observe',async t=>{
  const c = await fixture(t);
  await assert.rejects(parity(config,'initial',c.root,{...env,NEKO_A05_PARITY_APPROVED:'0'}),/approval/);
  let count = 0;
  for (const phase of ['initial','updated','deleted']) {
    c.phase = phase;
    const report = await parity(config,phase,c.root,env);
    assert.equal(report.status,'PASS',JSON.stringify(report.failure));
    const questions = report.entries.filter(e=>e.id.startsWith('Q'));
    count += questions.length;
    if (phase==='initial') for (const row of questions.slice(45,50)) {
      for (const stack of ['nuxt','go','rust']) assert.deepEqual(row.rows[stack].codes,[403]);
    }
    if (phase==='deleted') assert.ok(report.coverage['D01@2'] > 0);
    for (const ext of ['md','json']) {
      const body = await readFile(join(c.root,phase,'comparison.'+ext),'utf8');
      assert.doesNotMatch(body,/private text|conversation_id|实验室|Bearer|message_id/);
    }
  }
  assert.equal(count,60);
});

for (const fault of ['foreign','version','allow','refuse','stale']) {
  test('parity fails on '+fault,async t=>{
    const c = await fixture(t);
    if (fault==='stale') {
      assert.equal((await parity(config,'initial',c.root,env)).status,'PASS');
      c.phase = 'updated';
    }
    c.fault = fault;
    const report = await parity(config,c.phase,c.root,env);
    assert.equal(report.status,'FAIL');
    if (fault==='refuse') assert.ok(report.entries.some(e=>e.fields.includes('outcome')));
    else {
      assert.equal(report.failure.stack,'go');
      assert.equal(report.failure.step,fault==='allow' ? 'Q46' : fault==='stale' ? 'history-Q01' : 'Q01');
    }
  });
}
