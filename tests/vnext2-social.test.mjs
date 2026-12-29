import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { transform } from 'esbuild';
import { createRenderer, h, nextTick } from 'vue';
import {
  createVNext2Social, maxStatusTtlMs, reactionEmojis, SocialError, statusEmojis
} from '../server/services/social/vnext2-social.ts';

const flag = 'NEKO_VNEXT2_SOCIAL_ENABLE';
const now = Date.parse('2026-12-29T15:59:59.000Z');
const status = {emoji:'🎧',text:'听歌中',expiresAt:'2026-12-29T16:00:00Z'};
const uuid = 'e994a7fc-842b-4782-a8ce-41fc49d8de50';
const key1 = 'posts/images/1/2026/12/'+uuid+'.webp';
const key2 = 'posts/b13/v1/1/22/'+uuid+'/original';
const cover = key=>({cover_url:'/storage/'+key});
const asset = (storageKey,mediaId)=>({storageKey,mediaId,ownerId:1,accessScope:'public',mediaType:'image',
  mimeType:'image/webp',status:'ready',objectVersion:'v1'});

function fails(promise,statusCode) {
  return assert.rejects(promise,error=>error instanceof SocialError && error.statusCode===statusCode &&
    error.code===statusCode*100+1 && !/secret|storage|redis|oracle/i.test(error.message));
}

function fixture(t) {
  const old = process.env[flag];
  process.env[flag] = '1';
  t.after(()=>{ if (old===undefined) delete process.env[flag]; else process.env[flag]=old; });
  const post = {authorId:1,kind:'post',deleted:false,canView:true};
  const state = {
    now, transactions:0, reads:0, failRelease:false, blocked:new Set(),
    users:new Map([1,2,3,4].map(id=>[id,{active:true,profileVisibility:'public'}])),
    posts:new Map([[11,post],[12,{...post}]]),
    assets:new Map([[key1,asset(key1,21)],[key2,asset(key2,22)]]),
    data:{profiles:new Map(),releases:[],rows:new Map(),writes:0}
  };
  const edges = (a,b)=>({outgoing:state.blocked.has(a+':'+b),incoming:state.blocked.has(b+':'+a)});
  const locks = new Map();
  const repo = {
    async transaction(scope,run) {
      state.transactions++;
      const key = scope.kind+':'+scope.id;
      const previous = locks.get(key) ?? Promise.resolve();
      let release;
      locks.set(key,new Promise(resolve=>{release=resolve;}));
      await previous;
      const data = structuredClone(state.data);
      const get = id=>data.profiles.get(id) ?? {cover:null,status:null};
      const patch = (id,input)=>{ data.writes++; data.profiles.set(id,{...get(id),...input}); };
      try {
        const result = await run({
          nowMs:state.now,
          account:async id=>state.users.get(id) ?? null,
          blocks:async (a,b)=>edges(a,b),
          profile:async id=>get(id),
          mediaByKey:async key=>{state.reads++;return state.assets.get(key) ?? null;},
          async setCover(id,cover) { patch(id,{cover}); },
          async setStatus(id,status) { patch(id,{status}); },
          async enqueueRelease(command) {
            if (state.failRelease) throw Error('secret oracle failure');
            data.releases.push(command);
          },
          post:async (_,id)=>state.posts.get(id) ?? null,
          async reactionRows(id,viewer,author) {
            return [...data.rows.values()].filter(row=>row.postId===id).map(row=>({
              ...row,active:state.users.get(row.userId)?.active,
              viewerEdges:edges(viewer,row.userId),authorEdges:edges(author,row.userId)
            }));
          },
          async setReaction(postId,userId,emoji,present) {
            const unique = [postId,userId,emoji].join(':');
            data.writes++;
            if (present) data.rows.set(unique,{postId,userId,emoji});
            else data.rows.delete(unique);
          }
        });
        if (scope.write) state.data = data;
        return result;
      } finally { release(); }
    }
  };
  return {state,api:createVNext2Social(repo),second:createVNext2Social(repo)};
}

test('only exact opt-in enables any operation, before validation or storage access',async t=>{
  const {state,api} = fixture(t);
  for (const value of [undefined,'0','true',' 1','01']) {
    if (value===undefined) delete process.env[flag]; else process.env[flag]=value;
    for (const operation of Object.values(api)) await fails(operation(0,0,{}),404);
  }
  assert.equal(state.transactions,0);
});

test('a queued mutation cannot outlive feature revocation while acquiring its lock',async t=>{
  const {state,api} = fixture(t);
  const pending = api.setCover(1,1,cover(key1));
  assert.equal(state.transactions,1);
  process.env[flag] = '0';
  await fails(pending,404);
  assert.equal(state.data.writes,0);
  assert.equal(state.reads,0);
});

test('all operations require an active actor, canonical IDs and self-only profile mutations',async t=>{
  const {state,api} = fixture(t);
  state.users.get(4).active = false;
  for (const operation of Object.values(api)) {
    await fails(operation(0,1),401);
    await fails(operation(4,1),401);
    for (const badId of ['1',-1,1.5,2**53,NaN]) await fails(operation(1,badId),400);
  }
  for (const operation of [api.setCover,api.removeCover,api.setStatus,api.removeStatus]) {
    await fails(operation(2,1,status),403);
  }
  await fails(api.setCover(1,1,{...cover(key1),ownerId:2}),400);
  await fails(api.setStatus(1,1,{...status,user_id:2}),400);
  await fails(api.addReaction(1,11,{emoji:'👍',actorId:2}),400);
  assert.equal(state.data.writes,0);
});

test('ordinary and B1.3 covers bind once, replace and remove with exactly one release per binding',async t=>{
  const {api,state,second} = fixture(t);
  assert.deepEqual(await api.getProfile(2,1),{viewer_id:2,user_id:1,cover_url:null,status:null});
  await Promise.all([api,second].map(service=>service.setCover(1,1,cover(key1))));
  const first = state.data.profiles.get(1).cover;
  assert.equal(state.data.writes,1);
  assert.equal((await api.getProfile(2,1)).cover_url,cover(key1).cover_url);
  await api.setStatus(1,1,status);
  const changed = await api.setCover(1,1,cover(key2));
  assert.equal(changed.cover_url,cover(key2).cover_url);
  assert.equal(changed.status.text,status.text);
  assert.deepEqual(state.data.releases,[{...first,kind:'release-profile-cover-if-unreferenced',ownerId:1}]);
  const secondBinding = state.data.profiles.get(1).cover;
  await Promise.all([api.removeCover(1,1),second.removeCover(1,1)]);
  assert.equal(state.data.releases.length,2);
  assert.equal(state.data.releases[1].bindingId,secondBinding.bindingId);
  assert.equal((await api.getProfile(1,1)).cover_url,null);
  await api.setCover(1,1,cover(key1));
  assert.notEqual(state.data.profiles.get(1).cover.bindingId,first.bindingId);
});

test('failed cleanup enqueue rolls back both replacement and removal without leaking driver errors',async t=>{
  const {api,state} = fixture(t);
  await api.setCover(1,1,cover(key1));
  state.failRelease = true;
  await fails(api.setCover(1,1,cover(key2)),503);
  await fails(api.removeCover(1,1),503);
  assert.equal(state.data.releases.length,0);
  assert.equal((await api.getProfile(1,1)).cover_url,cover(key1).cover_url);
});

test('arbitrary URLs, private keys, aliases and malformed originals never reach the media repository',async t=>{
  const {api,state} = fixture(t);
  const url = cover(key1).cover_url;
  for (const cover_url of [null,1,'','http://169.254.169.254/','https://cdn.example'+url,'//host'+url,
    'data:image/png;base64,AAAA','javascript:alert(1)','/api/v2/media/21/content','/storage/private/post/'+key1,
    '/storage/../'+key1,'/storage/%2e%2e/'+key1,url+'?key=1',url+'#x',url+'\n',url+'.thumb.jpg',
    url.replace('/1/','/2/'),url.replace('/images/','\\images\\'),url.replace('webp','svg'),
    cover(key2.replace('original','medium.jpg')).cover_url]) await fails(api.setCover(1,1,{cover_url}),400);
  assert.equal(state.reads,0);
});

test('cover ownership, public image state and immutable object identity are rechecked',async t=>{
  const {api,state} = fixture(t);
  await api.setCover(1,1,cover(key2));
  const original = state.assets.get(key2);
  for (const invalid of [{ownerId:2},{mediaId:23},{status:'deleted'},{accessScope:'chat'},{accessScope:'post'},
    {mediaType:'video'},{mimeType:'image/svg+xml'},{storageKey:key1},{objectVersion:''}]) {
    state.assets.set(key2,{...original,...invalid});
    await fails(api.setCover(1,1,cover(key2)),404);
    assert.equal((await api.getProfile(2,1)).cover_url,null);
  }
  state.assets.set(key2,{...original,objectVersion:'v2'});
  assert.equal((await api.getProfile(2,1)).cover_url,null);
  state.assets.delete(key2);
  await fails(api.setCover(1,1,cover(key2)),404);
  assert.equal(state.data.releases.length,0);
});

test('status normalizes Unicode, masks contact details, expires at UTC equality and clears idempotently',async t=>{
  const {api,state} = fixture(t);
  const input = {...status,text:'  Cafe\u0301\n\t a@example.org\u202e 12345678  '};
  const result = await api.setStatus(1,1,input);
  assert.deepEqual(result.status,{emoji:'🎧',text:'Café *** ***',expiresAt:'2026-12-29T16:00:00.000Z'});
  await api.setStatus(1,1,input);
  assert.equal(state.data.writes,1);
  state.now += 999;
  assert.deepEqual((await api.getProfile(2,1)).status,result.status);
  state.now++;
  assert.equal((await api.getProfile(2,1)).status,null);
  await api.removeStatus(1,1);
  await api.removeStatus(1,1);
  assert.equal(state.data.writes,2);
  assert.equal(maxStatusTtlMs,86_400_000);
  for (const emoji of statusEmojis) {
    const updated = await api.setStatus(1,1,{emoji,text:'猫'.repeat(40),expiresAt:new Date(state.now+maxStatusTtlMs).toISOString()});
    assert.equal(updated.status.emoji,emoji);
  }
});

test('status rejects noncanonical UTC, invalid dates, nonfuture values, excessive TTL and unsafe text',async t=>{
  const {api,state} = fixture(t);
  for (const expiresAt of [null,now+100, new Date(now).toISOString(),new Date(now-1).toISOString(),
    new Date(now+maxStatusTtlMs+1).toISOString(),'2026-12-29T16:00:00+00:00','2026-12-29T16:00:00',
    '2026-12-29T24:00:00Z','2026-12-29T16:00:60Z','2026-12-29T16:00:00.1Z']) {
    await fails(api.setStatus(1,1,{...status,expiresAt}),400);
  }
  state.now = Date.parse('2026-02-28T23:00:00Z');
  await fails(api.setStatus(1,1,{...status,expiresAt:'2026-02-29T01:00:00Z'}),400);
  state.now = now;
  for (const text of [false,'\u202e\u0000 ', '猫'.repeat(41),'\ud800','<script>','Bearer secret',
    'token=secret','-----BEGIN PRIVATE KEY-----','https://example.com']) await fails(api.setStatus(1,1,{...status,text}),400);
  for (const emoji of ['a','👍👍','🎧\u200d','<img>',null,'😇','❤️‍🔥']) {
    await fails(api.setStatus(1,1,{...status,emoji}),400);
    await fails(api.addReaction(1,11,{emoji}),400);
    await fails(api.removeReaction(1,11,{emoji}),400);
  }
  assert.equal(state.data.writes,0);
});

for (const relation of ['1:2','2:1','private','inactive']) {
  test('profile and post visibility fail closed for '+relation,async t=>{
    const {api,state} = fixture(t);
    await api.setStatus(1,1,status);
    await api.setCover(1,1,cover(key1));
    if (relation==='private') state.users.get(1).profileVisibility = 'private';
    else if (relation==='inactive') state.users.get(1).active = false;
    else state.blocked.add(relation);
    await fails(api.getProfile(2,1),404);
    await fails(api.getReactions(2,11),404);
    await fails(api.addReaction(2,11,{emoji:'👍'}),404);
    await fails(api.removeReaction(2,11,{emoji:'👍'}),404);
    if (relation!=='inactive') assert.equal((await api.getProfile(1,1)).status.text,status.text);
    assert.equal(state.data.rows.size,0);
  });
}

test('ordinary posts only, with deleted and invisible targets indistinguishable from missing posts',async t=>{
  const {api,state} = fixture(t);
  for (const change of [{kind:'chat'},{kind:'group'},{kind:'repost'},{deleted:true},{canView:false},{authorId:99}]) {
    state.posts.set(11,{...state.posts.get(12),...change});
    await fails(api.getReactions(2,11),404);
    await fails(api.addReaction(2,11,{emoji:'👍'}),404);
  }
  await fails(api.getReactions(2,99),404);
});

test('two service instances race repeated requests and different emojis under one post lock',async t=>{
  const {api,second,state} = fixture(t);
  const race = method=>Promise.all(Array.from({length:16},(_,i)=>(i%2 ? api : second)[method](2,11,{emoji:'👍'})));
  const added = await race('addReaction');
  assert.ok(added.every(result=>result.reactions[0].count===1 && result.reactions[0].reacted_by_me));
  assert.equal(state.data.writes,1);
  const results = await Promise.allSettled(reactionEmojis.slice(1).map((emoji,i)=>
    (i%2 ? api : second).addReaction(2,11,{emoji})));
  assert.equal(results.filter(result=>result.status==='fulfilled').length,2);
  assert.equal(results.filter(result=>result.reason?.code===40901).length,3);
  await api.addReaction(2,11,{emoji:'👍'});
  assert.equal(state.data.writes,3);
  await api.addReaction(3,11,{emoji:'👍'});
  await api.addReaction(2,12,{emoji:'👍'});
  const removed = await race('removeReaction');
  assert.ok(removed.every(result=>result.reactions[0].count===1 && !result.reactions[0].reacted_by_me));
  assert.equal(state.data.writes,6);
  await api.addReaction(2,11,{emoji:'🎉'});
  assert.equal(state.data.rows.size,5);
});

test('reaction summaries filter both block directions against viewer and author without leaking reactor IDs',async t=>{
  const {api,state} = fixture(t);
  for (const id of [2,3,4]) await api.addReaction(id,11,{emoji:'❤️'});
  for (const edge of ['2:3','3:2','1:3','3:1']) {
    state.blocked = new Set([edge]);
    const view = await api.getReactions(2,11);
    assert.deepEqual(view.reactions[1],{emoji:'❤️',count:2,reacted_by_me:true});
    assert.deepEqual(Object.keys(view).sort(),['post_id','reactions','viewer_id']);
  }
  state.blocked.clear();
  state.users.get(3).active = false;
  assert.equal((await api.getReactions(2,11)).reactions[1].count,2);
});

// Compile the real templates and exercise their listeners with Vue's in-memory host renderer.
async function component(name) {
  const filename = name+'.vue';
  const source = await readFile(new URL('../app/components/social/'+filename,import.meta.url),'utf8');
  const {descriptor,errors} = parse(source,{filename});
  assert.deepEqual(errors,[]);
  const script = compileScript(descriptor,{id:name,inlineTemplate:true});
  const {code} = await transform(script.content,{loader:'ts',format:'esm'});
  const linked = code.replaceAll('from "vue"', 'from "'+import.meta.resolve('vue')+'"');
  return (await import('data:text/javascript;base64,'+Buffer.from(linked).toString('base64'))).default;
}

const [Banner,Badge,Bar] = await Promise.all(['ProfileCoverBanner','UserStatusBadge','PostReactionBar'].map(component));
function detach(node) {
  const children = node.parent?.children;
  if (children) children.splice(children.indexOf(node),1);
  node.parent = null;
}
const renderer = createRenderer({
  createElement:type=>({type,props:{},children:[]}),createText:text=>({text}),createComment:()=>({}),
  patchProp(node,key,_,value) { node.props[key] = value; },
  setText(node,text) { node.text = text; },
  setElementText(node,text) { node.text = text; node.children = []; },
  parentNode:node=>node.parent,nextSibling:node=>node.parent?.children[node.parent.children.indexOf(node)+1],
  insert(node,parent,anchor) {
    detach(node);
    node.parent = parent;
    if (anchor) parent.children.splice(parent.children.indexOf(anchor),0,node);
    else parent.children.push(node);
  },
  remove:detach
});

function mount(t,component,initial) {
  const root = {children:[]},props = {...initial};
  const render = patch=>renderer.render(h(component,{...Object.assign(props,patch)}),root);
  const flatten = node=>[node,...(node.children ?? []).flatMap(flatten)];
  const elements = type=>flatten(root).filter(node=>node.type && (!type || node.type===type));
  const text = ()=>flatten(root).map(node=>node.text ?? '').join('');
  const buttons = ()=>elements('button');
  t.after(()=>renderer.render(null,root));
  render({});
  return {elements,buttons,text,render};
}

const profile = {viewer_id:1,user_id:1,...cover(key1),status};
const summary = {viewer_id:1,post_id:11,reactions:reactionEmojis.map(emoji=>({emoji,count:0,reacted_by_me:false}))};

test('Web defaults off, rejects mismatched snapshots and uses native tactile buttons without glass',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now});
  for (const component of [Banner,Badge,Bar]) {
    const ui = mount(t,component,{viewerId:1,userId:1,postId:11,profile,summary});
    assert.equal(ui.elements().length,0);
    ui.render({enabled:true});
    assert.ok(ui.buttons().length);
    for (const button of ui.buttons()) {
      assert.equal(button.props.type,'button');
      assert.match(button.props.class,/pressable/);
      assert.match(button.props.class,/motion-reduce:transition-none/);
      assert.ok(button.props['aria-label'] || button.text.trim());
    }
    for (const node of ui.elements()) assert.doesNotMatch(node.props.class ?? '',/glass|backdrop-blur/);
    ui.render({viewerId:2});
    assert.equal(ui.elements().length,0);
    ui.render({viewerId:1,postId:12,userId:2});
    assert.equal(ui.elements().length,0);
  }
});

test('Web cover controls belong to the current owner and an image failure resets on account switch',async t=>{
  const calls = [];
  const ui = mount(t,Banner,{enabled:true,viewerId:1,userId:1,profile,
    onChoose:id=>calls.push(['choose',id]),onRemove:id=>calls.push(['remove',id])});
  const image = ui.elements('img')[0];
  assert.equal(image.props.src,cover(key1).cover_url);
  assert.equal(image.props.referrerpolicy,'no-referrer');
  const [choose,remove] = ui.buttons();
  choose.props.onClick(); remove.props.onClick();
  assert.deepEqual(calls,[['choose',1],['remove',1]]);
  image.props.onError();
  await nextTick();
  assert.match(ui.text(),/暂时无法显示/);
  ui.render({viewerId:2,profile:{...profile,viewer_id:2}});
  assert.equal(ui.elements('img').length,1);
  assert.equal(ui.buttons().length,0);
  const own = {viewer_id:2,user_id:2,...cover(key1.replace('/1/','/2/'))};
  ui.render({userId:2,profile:own});
  remove.props.onClick();
  choose.props.onClick();
  image.props.onError();
  await nextTick();
  assert.equal(ui.elements('img')[0].props.src,own.cover_url);
  ui.render({viewerId:1,userId:1,profile:{...profile,cover_url:'https://external.invalid/photo'}});
  assert.equal(ui.elements('img').length,0);
  assert.equal(calls.length,2);
});

test('Web badge clears at exact UTC expiry and cancels the old timer and controls on account switch',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now});
  const calls = [];
  const ui = mount(t,Badge,{enabled:true,viewerId:1,userId:1,profile,
    onEdit:id=>calls.push(['edit',id]),onClear:id=>calls.push(['clear',id])});
  assert.match(ui.text(),/听歌中/);
  assert.equal(ui.elements('time')[0].props.datetime,status.expiresAt);
  const [edit,clear] = ui.buttons();
  edit.props.onClick(); clear.props.onClick();
  assert.deepEqual(calls,[['edit',1],['clear',1]]);
  t.mock.timers.tick(999);
  await nextTick();
  assert.match(ui.text(),/听歌中/);
  t.mock.timers.tick(1);
  await nextTick();
  assert.doesNotMatch(ui.text(),/听歌中/);
  assert.equal(ui.buttons().length,1);
  ui.render({viewerId:2,userId:2,profile:{viewer_id:2,user_id:2,status:{...status,text:'新账号',expiresAt:new Date(now+2000).toISOString()}}});
  clear.props.onClick();
  assert.equal(calls.length,2);
  assert.match(ui.text(),/新账号/);
  ui.render({viewerId:3});
  t.mock.timers.tick(1000);
  await nextTick();
  assert.equal(ui.elements().length,0);
});

test('Web reaction intents are explicit, quota-aware and isolated from busy or stale snapshots',t=>{
  const intents = [];
  const ui = mount(t,Bar,{enabled:true,viewerId:1,postId:11,summary,onChange:intent=>intents.push(intent)});
  const event = {stopPropagation(){}};
  const first = ui.buttons()[0].props.onClick;
  assert.equal(ui.buttons().length,6);
  first(event);
  assert.deepEqual(intents,[{viewerId:1,postId:11,emoji:'👍',present:true}]);
  ui.render({busy:true});
  assert.ok(ui.buttons().every(button=>button.props.disabled));
  first(event);
  const selected = summary.reactions.map((row,i)=>i<3 ? {...row,count:1,reacted_by_me:true} : row);
  ui.render({busy:false,summary:{...summary,reactions:selected}});
  assert.equal(ui.buttons()[0].props['aria-pressed'],true);
  assert.equal(ui.buttons()[3].props.disabled,true);
  ui.buttons()[3].props.onClick(event);
  const withdraw = ui.buttons()[0].props.onClick;
  withdraw(event);
  assert.deepEqual(intents[1],{viewerId:1,postId:11,emoji:'👍',present:false});
  ui.render({viewerId:2,summary:{...summary,viewer_id:2}});
  first(event); withdraw(event);
  assert.equal(intents.length,2);
  assert.ok(ui.buttons().every(button=>button.props['aria-pressed']===false));
  ui.render({summary:{...summary,viewer_id:2,reactions:[...selected.slice(1),selected[1]]}});
  assert.equal(ui.elements().length,0);
});
