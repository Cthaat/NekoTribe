import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const compiled=await build({stdin:{contents:`export * from './app/services/ai-writing-controller.ts'; export * from './app/services/knowledge-visibility.ts'`,resolveDir:root,loader:'ts'},bundle:true,write:false,platform:'node',format:'esm'});
const {createWritingController,initialWritingState,citationTarget,watchKnowledgeVisibility}=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
test('terms citations resolve only known local section paths and never as posts',()=>{
 assert.deepEqual(citationTarget({kind:'terms',id:3,version:'a'.repeat(64)}),{kind:'terms',href:`/zh/auth/terms?citation=3.${'a'.repeat(64)}#conduct`});
 assert.deepEqual(citationTarget({kind:'terms',id:8,version:'a'.repeat(64)}),{kind:'terms',href:`/en/auth/terms?citation=8.${'a'.repeat(64)}#termination`});
 assert.equal(citationTarget({kind:'terms',id:3,version:'a'.repeat(64)+'\n'}),null);
 assert.equal(citationTarget({kind:'terms',id:9,post_id:42,version:'a'.repeat(64)}),null);
 assert.deepEqual(citationTarget({kind:'comment',id:3,post_id:42,version:'a'.repeat(64)}),{kind:'post',id:42});
});
test('group citations retain both group and post and require valid location fields', () => {
  const source = {kind:'group_comment',id:21,post_id:11,group_id:7,version:'a'.repeat(64)};
  assert.deepEqual(citationTarget(source), {kind:'group',groupId:7,postId:11,commentId:21});
  assert.deepEqual(citationTarget({...source,kind:'group_post',id:11}), {kind:'group',groupId:7,postId:11});
  assert.equal(citationTarget({...source,group_id:undefined}), null);
  assert.equal(citationTarget({...source,post_id:undefined}), null);
  assert.equal(citationTarget({...source,kind:'group_post'}), null);
  assert.equal(citationTarget({...source,kind:'comment'}), null);
});
test('knowledge conversations show insufficient evidence without writing a reply',async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled'});
  const messages=[];
  const api={async create(){return {conversation_id:'id'}},async append(id,content){messages.push({message_id:'u',sequence_no:1,role:'user',content});return 1;},async generate(){return {status:'insufficient_evidence',message:null}},async messages(id,after){return messages.filter(m=>m.sequence_no>after)},async list(){return {items:[{conversation_id:'id',purpose:'knowledge'},{conversation_id:'other',purpose:'writing'}],next_cursor:null}},async remove(){}};
  const controller=createWritingController(api,state,'knowledge');state.draft='猫';state.searchPhrase='猫';await controller.send();
  assert.equal(state.insufficientEvidence,true);assert.equal(state.refreshRequired,false);assert.equal(state.messages.length,1);
  await controller.loadHistory();assert.deepEqual(state.history.map(item=>item.conversation_id),['id']);
  controller.reset();assert.equal(state.insufficientEvidence,false);
});
test('knowledge history preserves citations and rejects malformed generation status',async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled'});
  const citation={kind:'post',id:7,version:'a'.repeat(64)};
  const messages=[{message_id:'a',sequence_no:1,role:'assistant',content:'answer',citations:[citation]}];
  const api={async create(){return {conversation_id:'id'}},async read(id){return {conversation_id:id,purpose:'knowledge'}},async append(id,content){messages.push({message_id:'u',sequence_no:2,role:'user',content});return 2;},async generate(){return {status:'unexpected'}},async messages(id,after){return messages.filter(m=>m.sequence_no>after)},async list(){return {items:[],next_cursor:null}},async remove(){}};
  const controller=createWritingController(api,state,'knowledge');await controller.select('id');
  assert.deepEqual(state.messages[0].citations,[citation]);state.draft='question';state.searchPhrase='猫';await controller.send();
  assert.equal(state.error,'generation');assert.equal(state.refreshRequired,true);
});
test('rechecking saved sources hides unverified answers and only reads history', async () => {
  const previous = {message_id:'a', sequence_no:1, role:'assistant', content:'old answer',
    citations:[{kind:'post', id:7, version:'a'.repeat(64)}]};
  const state = Object.assign(initialWritingState(), {id:'id', messages:[previous], draft:'keep my question'});
  let fail = true;
  const requests = [];
  const api = {
    async messages(id, after) {
      requests.push([id, after]);
      if (fail) throw Error('offline');
      return [{message_id:'a', sequence_no:1, role:'assistant', content:'公开资料已变更，历史回答不可用。'}];
    }
  };
  const controller = createWritingController(api, state, 'knowledge');
  await controller.retry(false);
  assert.equal(state.refreshRequired, true);
  assert.equal(state.error,'history');
  assert.deepEqual(state.messages, []);
  fail = false;
  await controller.retry(false);
  assert.equal(state.refreshRequired, false);
  assert.equal(state.messages[0].citations, undefined);
  assert.match(state.messages[0].content, /历史回答不可用/);
  assert.equal(state.draft,'keep my question');
  assert.deepEqual(requests,[['id',0],['id',0]]);
});
test('knowledge client uses the shared contract and safely encodes conversation IDs',async()=>{
  const built=await build({stdin:{contents:`export {knowledgeApi, scopedKnowledgeApi} from './app/api/v2/ai-knowledge.ts'`,resolveDir:root,loader:'ts'},bundle:true,write:false,platform:'node',format:'esm',plugins:[{name:'stub',setup(b){b.onResolve({filter:/^\.\/client$/},()=>({path:'client',namespace:'stub'}));b.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:`export async function v2RequestData(path,options){globalThis.__knowledgeCalls.push({path,options});return path.endsWith('/knowledge-generate')?{status:'insufficient_evidence',message:null}:path.endsWith('/messages')?[]:{};}`,loader:'js'}))}}]});
  const {knowledgeApi,scopedKnowledgeApi}=await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const {signal} = new AbortController();
  globalThis.__knowledgeCalls=[];await knowledgeApi.create(signal);await knowledgeApi.generate('a/b','猫',signal);
  assert.deepEqual(globalThis.__knowledgeCalls,[{path:'/api/v2/ai/conversations',options:{signal,method:'POST',body:{purpose:'knowledge'}}},{path:'/api/v2/ai/conversations/a%2Fb/knowledge-generate',options:{signal,method:'POST',body:{search_phrase:'猫'}}}]);delete globalThis.__knowledgeCalls;
  globalThis.__knowledgeCalls=[];
  await knowledgeApi.generate('a/b','猫',signal,true,7);
  assert.deepEqual(globalThis.__knowledgeCalls[0].options.body,{search_phrase:'猫',skill_id:'knowledge-answer',expected_sequence:7});
  globalThis.__knowledgeCalls=[];
  await scopedKnowledgeApi('personal').generate('a/b',undefined,signal);
  await knowledgeApi.messages('a/b',7,signal);
  const group = scopedKnowledgeApi('group',42);
  await group.generate('a/b','猫',signal);
  await group.messages('a/b',0,signal,7);
  const headers = {'x-neko-knowledge-capability':'group-knowledge-doc-v1'};
  assert.deepEqual(globalThis.__knowledgeCalls,[
    {path:'/api/v2/ai/conversations/a%2Fb/knowledge-generate',options:{signal,method:'POST'}},
    {path:'/api/v2/ai/conversations/a%2Fb/messages',options:{signal,query:{after_sequence:7,limit:50}}},
    {path:'/api/v2/ai/conversations/a%2Fb/knowledge-generate',options:{signal,headers,method:'POST',body:{search_phrase:'猫'}}},
    {path:'/api/v2/ai/conversations/a%2Fb/messages',options:{signal,headers,query:{before_sequence:7,limit:50}}}
  ]);
  delete globalThis.__knowledgeCalls;
});
test('group documents require the selected group, compatible client and exact public fields', async t => {
  const built = await build({
    entryPoints: [root + 'app/api/v2/ai-knowledge.ts'],
    bundle: true, write: false, platform: 'node', format: 'esm',
    plugins: [{ name: 'knowledge-wire', setup(builder) {
      builder.onResolve({filter: /^\.\/client$/}, () => ({path:'client',namespace:'wire'}));
      builder.onLoad({filter: /.*/, namespace:'wire'}, () => ({
        contents: 'export const v2RequestData = (path, options) => globalThis.__groupWire(path, options)'
      }));
    } }]
  });
  const { scopedKnowledgeApi } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
  const group = scopedKnowledgeApi('group', 7);
  const legacy = scopedKnowledgeApi('group', 7, false);
  const doc = {kind:'group_knowledge_doc', group_id:7, doc_id:33, revision:2, version:'b'.repeat(64)};
  const message = {conversation_id:'conv', message_id:'m', sequence_no:2, role:'assistant', content:'19:00', citations:[doc]};
  const requests = [];
  let response = message;
  t.after(() => { delete globalThis.__groupWire; });
  globalThis.__groupWire = (path, options) => {
    requests.push(options);
    return path.endsWith('/messages') ? [response] : {status:'generated', message:response};
  };
  assert.deepEqual(await group.messages('conv', 0), [message]);
  assert.equal((await group.generate('conv')).message.citations[0].revision, 2);
  await assert.rejects(legacy.messages('conv', 0), /invalid group document/);
  assert.equal(requests.at(-1).headers, undefined);
  await assert.rejects(scopedKnowledgeApi('public').messages('conv', 0), /outside current scope/);
  for (const change of [{id:33}, {post_id:33}, {revision:0}, {doc_id:1e15}, {version:'A'.repeat(64)}, {group_id:8}]) {
    response = {...message, citations:[{...doc, ...change}]};
    await assert.rejects(group.messages('conv', 0), /citation/);
    await assert.rejects(group.generate('conv'), /citation/);
  }
  response = {...message, role:'user'};
  await assert.rejects(group.messages('conv', 0), /citation/);
  response = {...message, content:'资料已变更，历史回答不可用。', citations:undefined};
  assert.deepEqual(await group.messages('conv', 0), [response]);
  response = {...message, citations:[{kind:'group_post', id:10, post_id:10, group_id:8, version:doc.version}]};
  assert.deepEqual(await scopedKnowledgeApi('public').messages('conv', 0), [response]);
  await assert.rejects(group.messages('conv', 0), /outside current scope/);
  await assert.rejects(scopedKnowledgeApi('personal').messages('conv', 0), /outside current scope/);
  globalThis.__groupWire = () => ({
    items:[{conversation_id:'other', purpose:'knowledge', knowledge_scope:'group', group_id:8}], next_cursor:null
  });
  await assert.rejects(group.list(null), /outside current scope/);
});

test('revoked group history clears visible answers on refresh, older page and list denial', async () => {
  for (const action of ['refresh','older','list','empty','switch']) {
    const state = Object.assign(initialWritingState(), {
      id:'conv', history:[{conversation_id:'conv'}], hasOlderMessages:true,
      messages:[{sequence_no:2, role:'assistant', content:'previous answer'}]
    });
    const denied = async () => { throw Object.assign(Error('denied'), {statusCode:403}); };
    const stateMessages = state.messages;
    const controller = createWritingController({
      knowledgeGroupId:7, read:denied,
      messages: ['list','empty'].includes(action) ? async () => stateMessages : denied,
      list: action === 'empty' ? async () => ({items:[],next_cursor:null}) : denied
    }, state, 'knowledge');
    if (action === 'list' || action === 'empty') await controller.loadHistory();
    else if (action === 'switch') await controller.select('other');
    else if (action === 'older') await controller.loadOlderMessages();
    else await controller.retry(false);
    assert.equal(state.id, null);
    assert.deepEqual(state.messages, []);
    assert.deepEqual(state.history, []);
    assert.equal(state.error, 'conversation-missing');
  }
});
test('failed group revalidation blocks sending to an invisible old conversation until it is rechecked', async () => {
  for (const action of ['switch','offline']) {
    const state = Object.assign(initialWritingState(), {
      id:'a', draft:'unsent', searchPhrase:'question', availability:'enabled',
      messages:[{sequence_no:2, role:'assistant', content:'old answer'}]
    });
    let offline = true, sends = 0;
    const api = {
      knowledgeGroupId:7,
      async read() { throw Object.assign(Error('missing'), {statusCode:404}); },
      async messages() {
        if (offline) throw Error('offline');
        return [{sequence_no:2, role:'assistant', content:'资料已变更，历史回答不可用。'}];
      },
      async append() { sends++; }
    };
    const controller = createWritingController(api, state, 'knowledge');
    if (action === 'switch') await controller.select('b');
    else await controller.loadHistory();
    assert.equal(state.id, 'a');
    assert.equal(state.refreshRequired, true);
    assert.deepEqual(state.messages, []);
    await controller.send();
    assert.equal(sends, 0);
    assert.equal(state.draft, 'unsent');
    offline = false;
    await controller.retry(false);
    assert.equal(state.refreshRequired, false);
    assert.equal(state.messages[0].content, '资料已变更，历史回答不可用。');
  }
});
test('sends the question once and retries with the updated search phrase',async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled'}), messages=[], phrases=[];let appends=0;
  const api={async create(){return {conversation_id:'id'}},async append(id,content){appends++;messages.push({message_id:'u',sequence_no:1,role:'user',content});return 1;},async generate(id,phrase){phrases.push(phrase);return {status:'insufficient_evidence',message:null}},async messages(id,after){return messages.filter(m=>m.sequence_no>after)},async list(){return {items:[],next_cursor:null}},async remove(){}};
  const controller=createWritingController(api,state,'knowledge');state.draft='社区里有什么猫？';state.searchPhrase=' 猫 ';await controller.send();
  state.searchPhrase='猫咪';await controller.retry();assert.equal(appends,1);assert.deepEqual(phrases,['猫','猫咪']);assert.equal(state.messages[0].content,'社区里有什么猫？');
});
test('invalid search phrase never appends the question',async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled'});let calls=0;
  const api={async create(){calls++;return {conversation_id:'id'}},async append(){calls++},async generate(){},async messages(){return []},async list(){return {items:[],next_cursor:null}},async remove(){}};
  const controller=createWritingController(api,state,'knowledge');state.draft='问题';
  for(const term of ['', '猫\n咪', '猫'.repeat(86), '\ud800']){state.searchPhrase=term;await controller.send();assert.equal(state.error,'search-invalid');}
  assert.equal(calls,0);assert.equal(state.draft,'问题');
});

test('visibility and bfcache events suspend once and wait for a visible page', () => {
  for (const hidden of [false, true]) {
    const page = Object.assign(new EventTarget(), { hidden });
    const host = new EventTarget();
    const events = [];
    const stop = watchKnowledgeVisibility(page, host, value => events.push(value));
    page.hidden = true;
    page.dispatchEvent(new Event('visibilitychange'));
    host.dispatchEvent(new Event('pagehide'));
    page.hidden = false;
    page.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(events, hidden ? [true] : [false, true]);
    host.dispatchEvent(new Event('pageshow'));
    host.dispatchEvent(new Event('pageshow'));
    host.dispatchEvent(new Event('pagehide'));
    page.hidden = true;
    host.dispatchEvent(new Event('pageshow'));
    page.hidden = false;
    page.dispatchEvent(new Event('visibilitychange'));
    stop();
    host.dispatchEvent(new Event('pagehide'));
    page.hidden = true;
    page.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(events, [...(hidden ? [] : [false]), true, false, true, false]);
  }
});

test('suspension aborts in-flight group history and retains only editor fields and scope', async () => {
  const state = Object.assign(initialWritingState(), {
    id: 'a', draft: 'question', searchPhrase: 'term', titleDraft: 'title',
    history: [{conversation_id: 'a'}], preview: 'private',
    messages: [{role: 'assistant', content: 'private'}]
  });
  let release, pendingSignal;
  const api = {
    knowledgeGroupId: 7,
    async read(id) { return {conversation_id: id, purpose: 'knowledge'}; },
    messages(id, after, signal) {
      pendingSignal = signal;
      return new Promise(resolve => { release = resolve; });
    }
  };
  const controller = createWritingController(api, state, 'knowledge');
  const old = controller.select('a');
  await new Promise(resolve => setImmediate(resolve));
  const saved = controller.suspendGroup();
  assert.deepEqual(saved, {groupId: 7, id: 'a', draft: 'question', searchPhrase: 'term', titleDraft: 'title'});
  assert.equal(pendingSignal.aborted, true);
  release([{sequence_no: 1, role: 'assistant', content: 'late'}]);
  await old;
  assert.deepEqual(state, initialWritingState());
  assert.equal(controller.resumeGroup(saved, 'a', () => true), false);
});

test('group resume needs a matching route and session, reads fresh history and never sends', async () => {
  const saved = {groupId: 7, id: 'a', draft: 'question', searchPhrase: 'term', titleDraft: 'title'};
  for (const result of ['ok', 'offline', 403, 404]) {
    const state = Object.assign(initialWritingState(), {availability: 'enabled'});
    const calls = [];
    const api = {
      knowledgeGroupId: 7,
      async read(id) {
        calls.push(['read', id]);
        if (typeof result === 'number') throw Object.assign(Error('gone'), {statusCode: result});
        return {conversation_id: id, purpose: 'knowledge'};
      },
      async messages(id) {
        calls.push(['messages', id]);
        if (result === 'offline') throw Error('offline');
        return [{sequence_no: 2, role: 'assistant', content: 'redacted'}];
      },
      async append() { calls.push('append'); },
      async generate() { calls.push('generate'); }
    };
    const controller = createWritingController(api, state, 'knowledge');
    assert.equal(controller.resumeGroup(saved, 'b', () => true), false);
    assert.equal(controller.resumeGroup(saved, 'a', () => false), false);
    assert.equal(controller.resumeGroup({...saved, groupId: 8}, 'a', () => true), false);
    assert.equal(state.draft, '');
    assert.equal(controller.resumeGroup(saved, 'a', () => true), true);
    assert.equal(state.refreshRequired, true);
    assert.deepEqual(state.messages, []);
    await new Promise(resolve => setImmediate(resolve));
    if (result === 'offline') await controller.send();
    assert.equal(state.draft, 'question');
    assert.equal(state.id, typeof result === 'number' ? null : 'a');
    assert.equal(state.refreshRequired, result === 'offline');
    assert.deepEqual(state.messages.map(item => item.content), result === 'ok' ? ['redacted'] : []);
    assert.deepEqual(calls, typeof result === 'number' ? [['read', 'a']] : [['read', 'a'], ['messages', 'a']]);
  }
  const state = Object.assign(initialWritingState(), {draft: 'public'});
  const controller = createWritingController({}, state, 'knowledge');
  assert.equal(controller.suspendGroup(), undefined);
  assert.equal(controller.resumeGroup(saved, 'a', () => true), false);
  assert.equal(state.draft, 'public');
});
