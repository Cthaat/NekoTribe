import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build, transform } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepareDiscussion, discussionDraft, stageDiscussionDraft, takeDiscussionDraft } from '../app/utils/ai-discussion-draft.ts';

const root=fileURLToPath(new URL('../',import.meta.url));
const compiled=await build({stdin:{contents:`export * from './app/services/ai-writing-controller.ts'; export * from './app/utils/ai-post-draft.ts';`,resolveDir:root,loader:'ts'},bundle:true,write:false,platform:'node',format:'esm'});
const {aiMessageBytes,aiMessageContent,aiMessageMaxBytes,createWritingController,initialWritingState,stageAiPostDraft,takeAiPostDraft,canUseAiPost}=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

test('discussion prefill keeps only public post text and its visible comments within the budget', () => {
  const post = { id: 42, visibility: 'public', content: ' Main post ' };
  const comments = [{ postId: 9, content: 'wrong post' }, { postId: 42, content: ' first comment ' },
    ...Array.from({ length: 20 }, (_, i) => ({ postId: 42, content: `comment ${i}` }))];
  assert.equal(discussionDraft(post, comments).split('\n\n').length, 21);
  assert.match(discussionDraft(post, comments), /^Main post\n\nfirst comment/);
  assert.equal(discussionDraft(post, [{ postId: 42, content: '界'.repeat(6000) }]), 'Main post');
  assert.equal(discussionDraft({ ...post, visibility: 'followers' }, comments), '');
  const app = {};
  stageDiscussionDraft(app, 1, {text:'old',verify:assert.fail});
  assert.equal(takeDiscussionDraft(app, 2), undefined);
  stageDiscussionDraft(app, 2, {text:'open only once',verify:assert.fail});
  assert.equal(takeDiscussionDraft(app, 2)?.text, 'open only once');
  assert.equal(takeDiscussionDraft(app, 2), undefined);
});

test('group discussion rechecks visibility before preparing a writing draft', async () => {
  const page = readFileSync(new URL('../app/composables/useGroupPostDiscussion.ts', import.meta.url), 'utf8');
  const start = page.indexOf('const canSummarizeDiscussion');
  const end = page.indexOf('async function sendGroupComment', start);
  assert.ok(start >= 0 && end > start);
  const { code } = await transform(`
    export function fixture(getGroupPost, listGroupPostComments, prepareDiscussion, stageDiscussionDraft) {
      const app = {runWithContext:fn=>fn()}, opened = [], reported = [];
      const router = {currentRoute:{value:{path:'/ai/writing'}},async push(path){opened.push(path)}};
      const authQueueFor = () => ({revision:1,isIdentityChanging:false,subscribe:()=>()=>{}});
      const currentCommentScope = () => () => true;
      const preferenceStore = {isLoggedIn:true};
      const summaryPending = {value:false};
      const commentPost = {value:{id:42,content:'old post',group:{id:7,privacy:'public',isActive:true,isMember:true,canComment:true}}};
      const comments = {value:[
        {id:1,postId:42,content:'old comment'},
        {id:2,postId:42,content:'deleted comment'},
        {id:3,postId:43,content:'wrong post'}
      ]};
      const commentRequest = 1, commentSort = {value:'newest'};
      const citedComment = {value:undefined};
      const computed = fn => ({get value(){return fn()}});
      const localePath = path => path, t = key => key, toast = {error: key => reported.push(key)};
      ${page.slice(start,end)}
      return {app,opened,reported,citedComment,summarizeGroupDiscussion};
    }
  `, {loader:'ts',format:'esm'});
  const { fixture } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  let privacy = 'private', isMember = true, canComment = true;
  const view = fixture(async (groupId, postId) => {
    assert.deepEqual([groupId,postId],[7,42]);
    return {id:42,content:'current post',group:{id:7,privacy,isActive:true,isMember,canComment}};
  },async (...params) => {
    assert.deepEqual(params,[7,42,1,20,undefined,'newest']);
    return {comments:[
      {id:1,postId:42,content:'edited comment'},
      {id:4,postId:42,content:'unseen comment'},
      {id:2,postId:43,content:'wrong post'}
    ]};
  },prepareDiscussion,stageDiscussionDraft);
  await view.summarizeGroupDiscussion();
  assert.deepEqual(view.opened,[]);
  assert.equal(takeDiscussionDraft(view.app,1),undefined);
  assert.deepEqual(view.reported,['groups.posts.summaryUnavailable']);
  privacy = 'public';
  await view.summarizeGroupDiscussion();
  assert.deepEqual(view.opened,['/ai/writing']);
  const review = takeDiscussionDraft(view.app,1);
  assert.equal(review.text,'current post\n\nedited comment');
  assert.equal(await review.verify(new AbortController().signal),true);
  assert.equal(review.anchor.sourceType,'group_post');
  assert.equal(review.anchor.groupId,7);
  assert.equal(review.anchor.postId,42);
  assert.equal(review.anchor.visibility,'public');
  assert.match(review.anchor.snapshotDigest,/^[0-9a-f]{64}$/);
  isMember = false;
  assert.equal(await review.verify(new AbortController().signal),false);
  isMember = true;
  canComment = false;
  assert.equal(await review.verify(new AbortController().signal),false);
  canComment = true;
  privacy = 'private';
  assert.equal(await review.verify(new AbortController().signal),false);
});

test('ordinary post summary transfers only refreshed public content', async () => {
  const page = readFileSync(new URL('../app/composables/useTweetDiscussion.ts', import.meta.url), 'utf8');
  const start = page.indexOf('async function openDiscussionSummary(');
  const end = page.indexOf('function clearInteractions(', start);
  assert.ok(start >= 0 && end > start);
  const { code } = await transform(`
    export function fixture(v2GetPost, v2ListComments, prepareDiscussion, stageDiscussionDraft) {
      const app = {runWithContext:fn=>fn()}, opened = [];
      const router = {currentRoute:{value:{path:'/ai/writing'}},async push(path){opened.push(path)}};
      const active = () => true, currentPage = () => active;
      const currentPostId = {value:42}, citedCommentId = {value:undefined};
      const preferenceStore = {isLoggedIn:true}, auth = {revision:1,subscribe:()=>()=>{}};
      const summaryPending = {value:false};
      const tweet = {value:{id:42,visibility:'public',content:'old post'}};
      const comments = {value:[{id:1,postId:42,content:'old comment'}]};
      const commentViewRevision = 1, tweetRevision = 1;
      const localePath = path => path, t = key => key, toast = {error(){}};
      ${page.slice(start,end)}
      return {app,opened,openDiscussionSummary};
    }
  `, {loader:'ts',format:'esm'});
  const { fixture } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  let visibility = 'followers';
  const view = fixture(async () => ({id:42,visibility,content:'current post'}),
    async (id, query) => {
      assert.equal(id,42);
      assert.deepEqual(query,{page:1,pageSize:20,sort:'oldest'});
      return {items:[{id:1,postId:42,content:'edited comment'},{id:2,postId:42,content:'unseen comment'}]};
    },prepareDiscussion,stageDiscussionDraft);
  await view.openDiscussionSummary();
  assert.deepEqual(view.opened,[]);
  assert.equal(takeDiscussionDraft(view.app,1),undefined);
  visibility = 'public';
  await view.openDiscussionSummary();
  assert.deepEqual(view.opened,['/ai/writing']);
  const review = takeDiscussionDraft(view.app,1);
  assert.equal(review.text,'current post\n\nedited comment');
  assert.equal(await review.verify(new AbortController().signal),true);
  assert.equal(review.anchor.sourceType,'post');
  assert.equal(review.anchor.groupId,undefined);
  visibility = 'private';
  assert.equal(await review.verify(new AbortController().signal),false);
});

test('a staged post draft is consumed once by the same app and session', () => {
  const app = {};
  const cancel = stageAiPostDraft(app, 1, 'previous');
  stageAiPostDraft(app, 1, '  keep the draft text  ');
  cancel();
  assert.equal(takeAiPostDraft({}, 1), '');
  assert.equal(takeAiPostDraft(app, 1), '  keep the draft text  ');
  assert.equal(takeAiPostDraft(app, 1), '');
  stageAiPostDraft(app, 1, 'expired');
  assert.equal(takeAiPostDraft(app, 2), '');
  assert.equal(takeAiPostDraft(app, 1), '');
  stageAiPostDraft(app, 2, 'cancelled')();
  assert.equal(takeAiPostDraft(app, 2), '');
});

test('new sessions send only explicit titles and reject titles beyond the shared limit', async () => {
  const titles = [];
  const state = Object.assign(initialWritingState(), {availability:'enabled', draft:'private source text'});
  const controller = createWritingController({
    async create(_signal,title) {titles.push(title);return {conversation_id:'new'}},
    async append() {},
    async generate() {},
    async messages() {return []},
  },state);
  state.titleDraft = '😀'.repeat(101);
  await controller.send();
  assert.equal(state.error,'title-too-long');
  assert.deepEqual(titles,[]);
  state.titleDraft = '  公告草稿  ';
  await controller.send();
  assert.deepEqual(titles,['公告草稿']);
  assert.equal(state.titleDraft,'');
  controller.reset();
  state.draft = 'second private draft';
  await controller.send();
  assert.deepEqual(titles,['公告草稿',undefined]);
});

test('writing byte budget includes the mode instruction and prevents an overlong conversation write', async () => {
  const state = Object.assign(initialWritingState(), {availability:'enabled', draft:'界'.repeat(21844)});
  const instruction = '改';
  let created = 0;
  const stored = [];
  const controller = createWritingController({
    async create() {created++; return {conversation_id:'new'};},
    async append(_id, content) {stored.push({message_id:'u', sequence_no:1, role:'user', content}); return 1;},
    async messages() {return stored;},
    async generate() {},
  }, state);
  assert.equal(aiMessageBytes(aiMessageContent(state.draft, instruction)), aiMessageMaxBytes + 1);
  await controller.send(instruction);
  assert.equal(state.error, 'too-long');
  assert.equal(created, 0);
  assert.equal(state.draft.length, 21844);

  state.draft = '界'.repeat(21843) + 'ab';
  await controller.send(instruction);
  assert.equal(created, 1);
  assert.equal(aiMessageBytes(stored[0].content), aiMessageMaxBytes);
});

test('stopping generation preserves the submitted message and reconciles a late commit', async () => {
  const started = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const state = Object.assign(initialWritingState(),{availability:'enabled',id:'id',draft:'keep this question'});
  const stored = [];
  let calls = 0;
  const controller = createWritingController({
    async append(id,content) {stored.push({message_id:'u',sequence_no:1,role:'user',content});return 1;},
    async generate(id,phrase,signal) {calls++; started.resolve(signal); return receipt.promise;},
    async messages() {return [...stored];},
  },state);
  const sending = controller.send('Polish the following text.');
  const signal = await started.promise;
  assert.equal(state.generating,true);
  controller.stopGeneration();
  assert.equal(signal.aborted,true);
  stored.push({message_id:'a',sequence_no:2,role:'assistant',content:'committed reply'});
  receipt.resolve({});
  await sending;
  assert.equal(state.error,'generation-stopped');
  assert.equal(state.refreshRequired,true);
  assert.equal(state.generating,false);
  assert.deepEqual(state.messages.map(message=>message.role),['user']);
  assert.equal(state.messages[0].content,'Polish the following text.\n\nkeep this question');
  await controller.retry();
  assert.equal(calls,1);
  assert.deepEqual(state.messages.map(message=>message.role),['user','assistant']);
  assert.equal(state.refreshRequired,false);
});

test('a disappeared conversation restores the submitted draft and ignores stale history', async () => {
  const stale = Promise.withResolvers();
  const state = Object.assign(initialWritingState(),{id:'gone',draft:'keep my draft',availability:'enabled'});
  const appends = [];
  const unavailable = Object.assign(new Error('Not found'),{statusCode:404});
  const controller = createWritingController({
    async create() {return {conversation_id:'new'}},
    async append(id,content) {appends.push({id,content});return 1;},
    async generate(id) {if (id === 'gone') throw unavailable},
    async messages() {return [{message_id:'u',sequence_no:1,role:'user',content:'keep my draft'}]},
    list() {return stale.promise},
  },state);
  const listing = controller.loadHistory();
  await controller.send();
  stale.resolve({items:[{conversation_id:'gone',purpose:'writing'}],next_cursor:null});
  await listing;
  assert.equal(state.id,null);
  assert.equal(state.draft,'keep my draft');
  assert.equal(state.refreshRequired,false);
  assert.deepEqual(state.messages,[]);
  assert.deepEqual(state.history,[]);
  assert.equal(state.error,'conversation-missing');
  assert.equal(appends.length,1);
  await controller.send();
  assert.deepEqual(appends.map(entry=>entry.id),['gone','new']);
});

test('closing the session aborts a pending append and ignores the late receipt',async()=>{
  const begun = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const state = Object.assign(initialWritingState(),{availability:'enabled',id:'id',draft:'private draft'});
  const controller = createWritingController({
    append(id,content,signal){begun.resolve(signal);return receipt.promise},
    messages(){assert.fail('expired session must not load messages')},
    generate(){assert.fail('expired session must not generate')},
  },state);
  const pending = controller.send();
  const signal = await begun.promise;
  controller.close();
  assert.equal(signal.aborted,true);
  receipt.resolve({});
  await pending;
  assert.deepEqual(state,initialWritingState());
});

function fixture() {
  const state=Object.assign(initialWritingState(), {availability:'enabled'}), messages=[];
  let appends=0,generations=0,failGeneration=true;
  const api={
    async create(){return {conversation_id:'id'}},
    async append(id,content){appends++;messages.push({message_id:'u',sequence_no:1,role:'user',content});return 1;},
    async read(id){return {conversation_id:id,purpose:'writing'}},
    async generate(){generations++;if(failGeneration){failGeneration=false;throw Error('timeout')}messages.push({message_id:'a',sequence_no:2,role:'assistant',content:'draft'})},
    async messages(id,after){return messages.filter(m=>m.sequence_no>after)},
    async list(){return {items:[{conversation_id:'id',purpose:'writing',title:'draft',updated_at:'today'}],next_cursor:null}},
    async remove(){messages.length=0}
  };
  return {state,controller:createWritingController(api,state),stats:()=>({appends,generations})};
}
test('publishes a confirmed conversation before append or inference finishes', async () => {
  const id = 'f1b5c80f-a1f4-44d6-898d-a5df6bc18bbb';
  const state = initialWritingState();
  state.availability = 'enabled';
  state.draft = 'unfinished';
  const events = [];
  let finishAppend;
  const pending = new Promise(resolve => { finishAppend = resolve; });
  const controller = createWritingController({
    async create() {events.push('create'); return {conversation_id:id}},
    async append() {events.push('append'); await pending; throw Error('offline')},
    async generate() {assert.fail('must await a confirmed append')}
  }, state);
  const send = controller.send(undefined, created => {
    assert.equal(created,id);
    assert.equal(state.id,id);
    events.push('link');
  });
  try {
    for (let attempt=0; attempt<10 && events.length<3; attempt++) await Promise.resolve();
    assert.deepEqual(events,['create','link','append']);
  } finally {
    finishAppend();
    await send;
  }
  assert.equal(state.id,id);
  assert.equal(state.draft,'unfinished');
  assert.equal(state.error,'append-unknown');
});

test('failed generation can be retried without appending user message again',async()=>{
  const f=fixture();f.state.draft='request';await f.controller.send();
  assert.equal(f.state.error,'generation');assert.equal(f.state.refreshRequired,true);
  await f.controller.retry();
  assert.deepEqual(f.stats(),{appends:1,generations:2});assert.equal(f.state.messages.at(-1).content,'draft');
});
test('send and retry never switch to a different user message in a concurrent session', async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled',id:'id',draft:'my request'});
  const rows=[], sequences=[];
  const controller=createWritingController({
    async append(id,content){rows.push({message_id:'u1',sequence_no:1,role:'user',content});return 1;},
    async messages(){return [...rows];},
    async generate(_id,_phrase,_signal,_skill,sequence){
      sequences.push(sequence);
      rows.push({message_id:'u2',sequence_no:2,role:'user',content:'request from another device'});
      throw Object.assign(Error('conflict'),{statusCode:409});
    },
  },state);
  await controller.send();
  assert.deepEqual(sequences,[1]);
  assert.equal(state.error,'sequence-conflict');
  assert.equal(state.refreshRequired,true);
  await controller.retry();
  assert.deepEqual(sequences,[1]);
  assert.equal(state.messages.at(-1).sequence_no,2);
  assert.equal(state.error,'sequence-conflict');
});
test('existing conversation can be selected and deleted',async()=>{
  const f=fixture();await f.controller.loadHistory();assert.equal(f.state.history[0].title,'draft');
  await f.controller.select('id');assert.equal(f.state.id,'id');
  await f.controller.remove();assert.equal(f.state.id,null);assert.deepEqual(f.state.messages,[]);
});
test('invalid history page keeps the list and retries from the same cursor', async () => {
  const state = initialWritingState();
  const row = conversation_id => ({conversation_id, purpose:'writing'});
  const pages = [
    {items:[row('a')], next_cursor:'a'},
    {items:[row('b'), row('b')], next_cursor:null},
    {items:[row('b')], next_cursor:'c'},
    {items:[row('b')], next_cursor:null},
  ];
  const cursors = [];
  const controller = createWritingController({async list(cursor) {
    cursors.push(cursor);
    return pages.shift();
  }}, state);
  await controller.loadHistory();
  for (let retry = 0; retry < 2; retry++) {
    await controller.loadHistory(false);
    assert.equal(state.error, 'history');
    assert.deepEqual(state.history.map(x => x.conversation_id), ['a']);
    assert.equal(state.historyCursor, 'a');
  }
  await controller.loadHistory(false);
  assert.deepEqual(state.history.map(x => x.conversation_id), ['a', 'b']);
  assert.deepEqual(cursors, [null, 'a', 'a', 'a']);
  assert.equal(state.historyCursor, null);
});
test('a saved reply with unavailable history can be recovered without regenerating', async () => {
  const state = Object.assign(initialWritingState(), {availability:'enabled', draft:'question'});
  const messages = [{message_id:'user', sequence_no:1, role:'user', content:'question'}];
  let calls = 0;
  let offline = false;
  const controller = createWritingController({
    async create() { return {conversation_id:'id'}; }, async append() {return 1;},
    async generate() {
      calls++;
      messages.push({message_id:'reply', sequence_no:2, role:'assistant', content:'draft'});
      offline = true;
    },
    async messages() { if (offline) throw Error('offline'); return [...messages]; },
  }, state);
  await controller.send();
  assert.equal(state.error, 'reply-saved');
  assert.equal(state.refreshRequired, true);
  await controller.retry();
  assert.equal(calls, 1);
  offline = false;
  await controller.retry(false);
  assert.equal(calls, 1);
  assert.equal(state.savedReplyPending, false);
  assert.equal(state.messages.at(-1).content, 'draft');
});
test('restores the recent window and prepends earlier messages on demand', async () => {
  const messages = Array.from({length: 55}, (_, index) => ({
    message_id: String(index + 1), sequence_no: index + 1, role: 'user', content: 'message',
  }));
  for (const legacy of [false, true]) {
    const state = initialWritingState();
    const calls = [];
    const controller = createWritingController({
      async read(id) { return {conversation_id:id,purpose:'writing'}; },
      async messages(id, after, signal, before) {
        calls.push([after, before]);
        if (before !== undefined && !legacy) return messages.filter(m => m.sequence_no < before).slice(-50);
        return messages.filter(m => m.sequence_no > after).slice(0, 50);
      },
    }, state);
    await controller.select('conversation');
    assert.deepEqual(state.messages.map(m=>m.sequence_no), messages.slice(5).map(m=>m.sequence_no));
    assert.deepEqual(calls, legacy ? [[0, 10000000000], [50, undefined]] : [[0, 10000000000]]);
    assert.equal(state.hasOlderMessages, true);
    await controller.loadOlderMessages();
    assert.deepEqual(state.messages.map(m=>m.sequence_no), messages.map(m=>m.sequence_no));
    assert.equal(state.hasOlderMessages, false);
  }
});
test('an empty older history page ends pagination without clearing current messages', async () => {
  const messages = Array.from({length:50}, (_, index) => ({
    message_id:String(index + 4), sequence_no:index + 4, role:'user', content:'message',
  }));
  const state = initialWritingState();
  const calls = [];
  const controller = createWritingController({
    async read(id) { return {conversation_id:id,purpose:'writing'}; },
    async messages(_id, _after, _signal, before) {
      calls.push(before);
      return messages.filter(message => message.sequence_no < before);
    },
  }, state);
  await controller.select('conversation');
  assert.equal(state.hasOlderMessages, true);
  await controller.loadOlderMessages();
  assert.equal(state.error, null);
  assert.equal(state.hasOlderMessages, false);
  assert.deepEqual(state.messages.map(message => message.sequence_no), messages.map(message => message.sequence_no));
  await controller.loadOlderMessages();
  assert.deepEqual(calls, [10000000000, 4]);
});
test('restoration reads messages only after matching conversation identity and purpose', async () => {
  const state = initialWritingState();
  let record = { conversation_id: 'id', purpose: 'knowledge' };
  let messageReads = 0;
  const controller = createWritingController({
    async read() { return record; },
    async messages() { messageReads++; return []; },
  }, state);

  await controller.select('id');
  assert.equal(state.error, 'conversation-missing');
  record = { conversation_id: 'other', purpose: 'writing' };
  await controller.select('id');
  assert.equal(state.error, 'conversation-missing');
  assert.equal(state.id, null);
  assert.equal(messageReads, 0);

  record = { conversation_id: 'id', purpose: 'writing' };
  await controller.select('id', () => false);
  assert.equal(messageReads, 0);
  await controller.select('id');
  assert.equal(state.id, 'id');
  assert.equal(messageReads, 1);
});

test('forward-only history finds earlier messages across sequence gaps', async () => {
  const sequences = [1, 4, ...Array.from({length:50}, (_, index) => 200 + index)];
  const messages = sequences.map(sequence => ({
    message_id:String(sequence), sequence_no:sequence, role:'user', content:'message',
  }));
  const state = initialWritingState();
  const controller = createWritingController({
    async read(id) { return {conversation_id:id,purpose:'knowledge'}; },
    async messages(_id, after) { return messages.filter(message => message.sequence_no > after).slice(0,50); },
  }, state, 'knowledge');
  await controller.select('conversation');
  assert.deepEqual(state.messages.map(message => message.sequence_no),sequences.slice(-50));
  await controller.loadOlderMessages();
  assert.deepEqual(state.messages.map(message => message.sequence_no),sequences);
  assert.equal(state.hasOlderMessages,false);
});
test('unknown append is never automatically repeated and requires refresh',async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled'});let appends=0;
  const api={async create(){return {conversation_id:'id'}},async append(){appends++;throw Error('timeout')},async generate(){throw Error('unexpected')},async messages(){return []},async list(){return {items:[],next_cursor:null}},async remove(){}};
  const controller=createWritingController(api,state);state.draft='request';await controller.send();await controller.send();
  assert.equal(appends,1);assert.equal(state.refreshRequired,true);assert.equal(state.error,'append-unknown');
  await controller.retry(false);assert.equal(state.refreshRequired,false);assert.equal(state.draft,'request');
});
test('reopening current knowledge history preserves local input and never resends', async () => {
  const state = Object.assign(initialWritingState(), {id:'id', availability:'enabled', refreshRequired:true});
  const saved = {message_id:'saved', sequence_no:1, role:'user', content:'previous question'};
  const controller = createWritingController({
    async read(id) { return {conversation_id:id, purpose:'knowledge'}; },
    async messages(_id, after) { return after < 1 ? [saved] : []; },
    async append() { assert.fail('history refresh appended a message'); },
    async generate() { assert.fail('history refresh started inference'); },
  }, state, 'knowledge');

  state.draft = 'next question';
  state.searchPhrase = 'search phrase';
  await controller.select('id');

  assert.equal(state.error, null);
  assert.equal(state.refreshRequired, false);
  assert.equal(state.draft, 'next question');
  assert.equal(state.searchPhrase, 'search phrase');
  assert.deepEqual(state.messages.map(message => message.message_id), ['saved']);
});
test('failed delete preserves current conversation and reports uncertainty',async()=>{
  const state=Object.assign(initialWritingState(), {availability:'enabled'});state.id='id';state.messages=[{message_id:'a',sequence_no:1,role:'assistant',content:'draft'}];
  const api={async create(){return {conversation_id:'id'}},async append(){},async generate(){},async messages(){return []},async list(){return {items:[],next_cursor:null}},async remove(){throw Error('timeout')}};
  await createWritingController(api,state).remove();assert.equal(state.id,'id');assert.equal(state.messages[0].content,'draft');assert.equal(state.error,'delete-unknown');
});

test('only included comments are pinned, with stable identity and exact content', async () => {
  let post = {id:7,content:'body',visibility:'public'};
  const included = {id:1,postId:7,content:'reply'};
  let comments = [included,included,{id:2,postId:7,content:'界'.repeat(6000)}];
  const review = await prepareDiscussion(7,new Set([1,2]),async()=>comments,async()=>post,()=>true);
  assert.equal(review.text,'body\n\nreply');
  const signal = new AbortController().signal;
  for (const items of [[],[included,included],[{...included,id:8}],
    [{...included,postId:8}],[{...included,content:'changed'}]]) {
    comments = items;
    assert.equal(await review.verify(signal),false);
  }
  comments = [included];
  assert.equal(await review.verify(signal),true);
  post = {...post,content:'changed'};
  assert.equal(await review.verify(signal),false);
  post = {...post,id:9,content:'body'};
  assert.equal(await review.verify(signal),false);
  await assert.rejects(prepareDiscussion(7,new Set(),assert.fail,async()=>post,()=>true),/UNAVAILABLE/);
});

test('reject changed discussion before create, after create and before inference, including retries', async () => {
  for (const failAt of [1,2,3,4]) {
    const f = fixture();
    let reads = 0;
    f.controller.prefillDiscussion({text:'public',async verify(){
      if (++reads === failAt) throw Error('unavailable');
      return true;
    }});
    f.state.draft = 'edited';
    await f.controller.send('summary');
    if (failAt === 4) await f.controller.retry();
    assert.equal(f.state.error,'discussion-changed');
    assert.equal(f.state.busy,false);
    assert.equal(f.state.id,failAt === 1 ? null : 'id');
    assert.deepEqual(f.stats(),{appends:failAt > 2 ? 1 : 0,generations:failAt > 3 ? 1 : 0});
    if (failAt < 3) assert.equal(f.state.draft,'edited');
  }
});

test('reset drops the source guard and session change cancels a pending check', async () => {
  const f = fixture();
  f.controller.prefillDiscussion({text:'source',verify:assert.fail});
  f.controller.reset();
  f.state.draft = 'independent';
  await f.controller.send();
  assert.equal(f.stats().appends,1);
  const next = fixture();
  let finish;
  next.controller.prefillDiscussion({text:'private',verify:()=>new Promise(resolve=>{ finish=resolve; })});
  const sending = next.controller.send();
  next.controller.close();
  finish(true);
  await sending;
  assert.deepEqual(next.state,initialWritingState());
  assert.deepEqual(next.stats(),{appends:0,generations:0});
});

test('a pending hand-off is purged immediately on identity change', () => {
  const app = {};
  let listener;
  const auth = {subscribe(fn){ listener=fn; return () => {listener=undefined;}; }};
  stageDiscussionDraft(app,1,{text:'staged',verify:assert.fail},auth);
  listener();
  assert.equal(listener,undefined);
  assert.equal(takeDiscussionDraft(app,1),undefined);
});

test('deleted or restricted source blocks send without discarding an edit', async () => {
  for (const reason of ['deleted','followers','private']) {
    let stale = false;
    const review = await prepareDiscussion(7,new Set(),assert.fail,async()=>{
      if (stale && reason==='deleted') throw Error('gone');
      return {id:7,visibility:stale?reason:'public',content:'initial'};
    },()=>true);
    const f=fixture();
    f.controller.prefillDiscussion(review);
    f.state.draft += ' user notes';
    stale = true;
    await f.controller.send();
    assert.equal(f.state.draft,'initial user notes');
    assert.equal(f.state.error,'discussion-changed');
    assert.deepEqual(f.stats(),{appends:0,generations:0});
  }
});

test('AI shortening prefills only, keeps current edits and respects session close', () => {
  const f=fixture(), reply='界'.repeat(281);
  assert.equal(f.controller.prefillShortening('a'.repeat(280),'shorten'),false);
  assert.equal(f.controller.prefillShortening(reply,'shorten'),true);
  assert.equal(f.state.draft,'shorten\n\n'+reply);
  assert.equal(f.controller.prefillShortening(reply,'replace'),false);
  assert.deepEqual(f.stats(),{appends:0,generations:0});
  f.controller.close();
  assert.equal(f.controller.prefillShortening(reply,'again'),false);
  assert.equal(f.state.draft,'');
});

test('embedded hand-off preserves attachments and tags on cancel, conflict and confirmation', async () => {
  const page = readFileSync(new URL('../app/composables/useComposerDraft.ts',import.meta.url),'utf8');
  const start = page.indexOf('function openWritingAssistant()');
  const end = page.indexOf('watch(writingOpen',start);
  assert.ok(start >= 0 && end > start);
  const {code} = await transform(`
    export function composer() {
      const tweetContent={value:'original'}, writingDraft={value:''}, writingOpen={value:false};
      const mediaBusy={value:false}, preferences={isLoggedIn:true}, MAX_CHARS=280;
      const auth={revision:1,isIdentityChanging:false};
      let writingRevision=0, assistantApplied=false;
      const tags=['tag'], attachments=[7];
      ${page.slice(start,end)}
      return {tweetContent, writingOpen, tags, attachments, openWritingAssistant, applyWritingDraft};
    }
  `,{loader:'ts',format:'esm'});
  const {composer} = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  const c = composer();
  c.openWritingAssistant();
  c.writingOpen.value=false;
  c.applyWritingDraft('cancelled');
  assert.equal(c.tweetContent.value,'original');
  c.openWritingAssistant();
  c.applyWritingDraft('x'.repeat(281));
  assert.equal(c.tweetContent.value,'original');
  c.tweetContent.value='manual edit';
  c.applyWritingDraft('stale');
  assert.equal(c.tweetContent.value,'manual edit');
  c.openWritingAssistant();
  c.applyWritingDraft('x'.repeat(280));
  assert.equal(c.tweetContent.value.length,280);
  assert.equal(c.writingOpen.value,false);
  assert.deepEqual(c.tags,['tag']);
  assert.deepEqual(c.attachments,[7]);
});

test('hand-off accepts an edited copy only within the existing UTF-16 post limit', () => {
  const original = '😀'.repeat(141);
  assert.equal(canUseAiPost(original),false);
  assert.equal(canUseAiPost('😀'.repeat(140)),true);
  assert.equal(canUseAiPost(' '.repeat(20)),false);
  assert.equal(canUseAiPost('x'.repeat(281)),false);
});
