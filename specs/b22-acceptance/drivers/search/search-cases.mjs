import { isDeepStrictEqual as same } from 'node:util';
import { positive } from './backend-io.mjs';
import { continuePage, CursorMismatch, UTC_FF6 } from './continue-page.mjs';

export const MIXED = 'mixed-sources-stable-page';
const SEARCH = '/api/v2/chat/messages/search';
const FILTER = ['q','scope','sender_id','start_at','end_at','limit'];
const HIT = ['channel_id','content','conversation_id','created_at','kind','message_id','sender_id'];
const RATE = ['ratelimit-limit','ratelimit-remaining','ratelimit-reset','retry-after'];
const stamp = text => typeof text === 'string' && UTC_FF6.test(text) && Number.isFinite(Date.parse(text));
const noStore = r => same(String(r.headers['cache-control'] ?? '').split(',').map(x=>x.trim().toLowerCase()).sort(),
  ['no-store','private']);
const shape = (o, keys) => o && typeof o === 'object' && same(Object.keys(o).sort(), keys);
const url = (route, filters) => route+'?'+new URLSearchParams(filters);
const search = filters => url(SEARCH,filters);
const filters = q => Object.fromEntries(FILTER.filter(k=>Object.hasOwn(q ?? {},k)).map(k=>[k,q[k]]));
const usable = q => typeof q === 'string' && q.trim() !== '';

function failed(r, status, code) {
  if (!r) return undefined;
  const j = r.json;
  return r.status === status && noStore(r) && j?.error === true && j.statusCode === status &&
    ['url','message','statusMessage'].every(k=>typeof j[k]==='string') &&
    j.data?.code === code && typeof j.data.message === 'string' && j.data.message.trim() !== '' &&
    Object.hasOwn(j.data,'data') && j.data.data === null && j.data.meta === null;
}

function page(r) {
  const j = r?.json;
  if (r?.status !== 200 || !noStore(r) || !shape(j,['code','data','message','meta']) ||
      j.code !== 200 || typeof j.message !== 'string' || !Array.isArray(j.data) ||
      !shape(j.meta,['has_next','next_before']) || typeof j.meta.has_next !== 'boolean' ||
      !j.data.every(x=>shape(x,HIT) && ['channel','direct'].includes(x.kind) &&
        positive(x.message_id) && positive(x.sender_id) && stamp(x.created_at) &&
        (x.content === null || typeof x.content === 'string') &&
        (x.kind === 'channel' ? positive(x.channel_id) && x.conversation_id === null
          : positive(x.conversation_id) && x.channel_id === null))) return false;
  const last = j.data.at(-1);
  if (!j.meta.has_next) return j.meta.next_before === null;
  return Boolean(last && same(j.meta.next_before,{before_at:last.created_at,before_kind:last.kind,before_id:last.message_id}));
}

function record(t, key, steps) {
  for (const [label, value] of steps) t.note(label,value);
  if (steps.some(([,value])=>value === false)) t.values[key] = false;
  else if (steps.every(([,value])=>value === true)) t.values[key] = true;
}

const rows = r => r.json.data.map(x=>[x.kind+':'+x.message_id,x.created_at]);

async function pages(t, key, limit, arm=false, side='consumer') {
  if (!usable(t.fixture.q)) return;
  const params = {q:t.fixture.q, scope:'all', limit};
  const first = await t.get('producer', key+'-first', search(params),{arm});
  if (!first) return;
  if (!page(first) || !first.json.meta.has_next) return {invalid:true, first};
  const stack = side === 'producer' ? t.producer : t.consumer;
  const context = {...t.req, target:t.producer+'->'+stack, actor:'owner'};
  try {
    const rest = await continuePage('search',context,first,cursor=>
      t.get(side,key+'-next',search({...params,...cursor}),{arm}));
    return {first,rest};
  } catch (error) {
    if (error instanceof CursorMismatch) return {invalid:true,first};
    return undefined;
  }
}

async function mixed(t) {
  const observed = await pages(t,'mixed',2);
  if (!observed) return;
  const {first,rest} = observed;
  if (observed.invalid) {
    t.values.hasNextByPage = [first.json?.meta?.has_next === true];
    if (page(first)) t.values.keysByPage = [rows(first).map(([id])=>id)];
    return;
  }
  t.values.hasNextByPage = [true,Boolean(page(rest) && rest.json.meta.has_next)];
  if (!page(rest)) {
    t.values.keysByPage = [rows(first).map(([id])=>id),null];
    return;
  }
  t.values.keysByPage = [first,rest].map(r=>rows(r).map(([id])=>id));
  t.values.lastNextBefore = rest.json.meta.next_before === null ? null : 'present';
  if (new Set([first,rest].flatMap(rows).map(([,time])=>time)).size !== 1) t.values.keysByPage[1] = null;
}

async function matchSeed(t,label,fixed={}, options={}) {
  const seed=t.fixture.probes?.[label];
  if (!seed || !Array.isArray(seed.rows) || !seed.rows.every(x=>Array.isArray(x) &&
      /^(channel|direct):[1-9][0-9]*$/.test(x[0]) && stamp(x[1]))) return undefined;
  const q={...filters(seed.query),...fixed};
  if (!usable(q.q)) return undefined;
  if (['utc-bounds','offset-bounds','sender-and-range'].includes(label)) {
    if (typeof q.start_at !== 'string' || typeof q.end_at !== 'string') return undefined;
    if (label === 'sender-and-range' && !positive(q.sender_id)) return undefined;
    if (label === 'utc-bounds' && !(UTC_FF6.test(q.start_at) && UTC_FF6.test(q.end_at))) return undefined;
    if (label === 'offset-bounds' && !/[+-]\d\d:\d\d$/.test(q.start_at)) return undefined;
  }
  const r=await t.get('producer',label,search(q),options);
  if (!r) return undefined;
  if (!page(r)) return false;
  const actual=rows(r);
  t.projected.set(label,actual);
  return same(actual,seed.rows) && r.json.meta.has_next===false &&
    (label !== 'sender-and-range' || r.json.data.every(x=>x.sender_id===q.sender_id));
}

async function literal(t) {
  const probes = [
    ['literal-percent', {q:'%'}], ['literal-underscore', {q:'_'}], ['literal-backslash', {q:'\\'}],
    ['unicode', {q:'消息'}], ['utc-bounds', {}], ['offset-bounds', {}], ['sender-and-range', {}]
  ];
  const matches=[];
  for (const [label,fixed] of probes) matches.push([label,await matchSeed(t,label,fixed)]);
  const utc=t.projected.get('utc-bounds'), offset=t.projected.get('offset-bounds');
  matches.push(['equivalent-offsets',utc && offset ? same(utc,offset) : undefined]);
  record(t,'literalAndRangeMatches',matches);
  const q = usable(t.fixture.q) ? t.fixture.q : '消息';
  const valid = await t.get('producer','utf8-400',search({q:'消息'.repeat(66)+'aaaa'}));
  const over = await t.get('producer','utf8-401',search({q:'消息'.repeat(66)+'aaaaa'}));
  const invalid=[];
  for (const [label,start_at] of [['invalid-calendar','2026-02-30T00:00:00Z'],
                                 ['invalid-fraction','2026-02-01T00:00:00.1234567Z']]) {
    invalid.push([label,failed(await t.get('producer',label,search({q,start_at})),400,40001)]);
  }
  record(t,'byteLimitAndInvalidInputs',[
    ['utf8-400',valid ? page(valid) : undefined],['utf8-401',failed(over,400,40001)],...invalid]);
}

const GRANTS = [
  'public-nonmember','private-nonmember','awaiting-approval','approval-equality',
  'muted-continuous','left','rejoined-equality','banned','restored-equality',
  'private-acl-lost','private-acl-regrant-equality','direct-archived-a','direct-archived-b',
  'direct-stranger-off-a','direct-stranger-off-b','direct-soft-deleted-a','direct-soft-deleted-b',
  'direct-owner-blocks-a','direct-owner-blocks-b','direct-peer-blocks-a','direct-peer-blocks-b'
];
const GRANT_EMPTY = new Set(['public-nonmember','private-nonmember','awaiting-approval',
  'left','banned','private-acl-lost','direct-soft-deleted-a','direct-soft-deleted-b','direct-owner-blocks-a','direct-owner-blocks-b','direct-peer-blocks-a','direct-peer-blocks-b']);

async function membership(t) {
  const checks=[];
  for (const label of GRANTS) {
    const scope=label.startsWith('direct-')?'direct':'channel';
    const value = await matchSeed(t,label,{scope},{arm:true,actor:label.endsWith('-b')?'peer':'owner'});
    const expected = t.fixture.probes?.[label]?.rows;
    checks.push([label,value===undefined ? undefined : value && (GRANT_EMPTY.has(label) ? expected.length===0 : expected.length>0)]);
  }
  for (const scope of ['channel','all']) {
    const label='grant-missing-'+scope;
    const r=usable(t.fixture.q) ? await t.get('producer',label,search({q:t.fixture.q,scope}),{arm:true}) : undefined;
    checks.push([label,failed(r,503,50301)]);
  }
  const {channelId,rootId}=t.fixture;
  const thread=positive(channelId) && positive(rootId) ? await t.get('producer','grant-missing-thread',
    '/api/v2/chat/channels/'+channelId+'/messages/'+rootId+'/thread',{arm:true}) : undefined;
  checks.push(['grant-missing-thread',failed(thread,503,50301)],
    ['legacy-proof-missing',await legacy(t,'legacy-proof-missing')]);
  for (const label of ['rejoined-old-root','restored-old-root','private-regrant-old-root']) {
    const oldRoot=t.fixture.probes?.[label]?.rootId;
    const response=positive(channelId) && positive(oldRoot) ? await t.get('producer',label,
      '/api/v2/chat/channels/'+channelId+'/messages/'+oldRoot+'/thread',{arm:true}) : undefined;
    checks.push([label,failed(response,404,40401)]);
  }
  record(t,'grantAndDirectMatrix',checks);
}

async function legacy(t,label) {
  const direct=label.endsWith('-direct');
  const id=direct?t.fixture.conversationId:t.fixture.channelId;
  const seed=t.fixture.probes?.[label];
  if (!positive(id) || !seed || !Array.isArray(seed.messageIds)) return undefined;
  const q=filters(seed.query);
  if (!usable(q.q)) return undefined;
  const route='/api/v2/chat/'+(direct?'direct-conversations':'channels')+'/'+id+'/messages';
  const r=await t.get('producer',label,url(route,q),{arm:true});
  if (!r) return undefined;
  const messages=Array.isArray(r.json?.data) ? r.json.data : r.json?.data?.messages;
  return r.status===200 && r.json?.code===200 && Array.isArray(messages) &&
    same(messages.map(x=>x.message_id),seed.messageIds);
}

async function historical(t) {
  const checks=[];
  for (const label of ['clock-session-a','clock-session-b']) {
    const expected=t.fixture.probes?.[label]?.rows;
    if (!Array.isArray(expected) || expected.length!==21) { checks.push([label,undefined]); continue; }
    const observed=await pages(t,label,20,true,'producer');
    if (!observed) { checks.push([label,undefined]); continue; }
    const {first,rest}=observed;
    if (observed.invalid || !page(rest)) { checks.push([label,false]); continue; }
    const all=[...rows(first),...rows(rest)];
    t.projected.set(label,all);
    checks.push([label,same(all,expected) && first.json.data.length===20 && rest.json.data.length===1 &&
      !rest.json.meta.has_next && new Set(all.map(([,at])=>at)).size<21 &&
      new Set(all.map(([id])=>id.split(':')[0])).size===2]);
  }
  const a=t.projected.get('clock-session-a'), b=t.projected.get('clock-session-b');
  checks.push(['session-timezones-equal',a && b ? same(a,b) : undefined]);
  const ambiguous = t.fixture.ambiguousScope;
  if (usable(t.fixture.q) && ['channel','direct'].includes(ambiguous)) {
    for (const scope of [ambiguous,'all']) {
      const label='clock-missing-'+scope;
      checks.push([label,failed(await t.get('producer',label,search({q:t.fixture.q,scope}),{arm:true}),503,50301)]);
    }
    checks.push(['clock-proven-source',await matchSeed(t,'clock-proven-source',
      {scope:ambiguous==='channel'?'direct':'channel'},{arm:true})]);
  } else checks.push(['clock-missing-source',undefined]);
  checks.push(['legacy-clock-missing',await legacy(t,'legacy-clock-missing')],
    ['legacy-clock-missing-direct',await legacy(t,'legacy-clock-missing-direct')]);
  record(t,'utcAndMissingSourceMatrix',checks);
}

async function zero(t) {
  const observed=await pages(t,'zero',2);
  if (!observed) return;
  const {first,rest}=observed;
  t.values.twoSourcesAndNextPage=!observed.invalid && page(rest) &&
    new Set([first,rest].flatMap(rows).map(([id])=>id.split(':')[0])).size===2;
}

async function bad(t) {
  const q=usable(t.fixture.q) ? t.fixture.q : '消息';
  const checks=[];
  for (const [label,actor] of [['anonymous',null],['revoked','revoked']]) {
    checks.push([label,failed(await t.get('producer',label,search({q}),{actor,arm:actor==='revoked'}),401,40101)]);
  }
  for (const [label,extra] of [
    ['duplicate','q=second'],['half-cursor','before_id=1'],['invalid-scope','scope=private'],
    ['unsafe-id','sender_id=9007199254740992'],['unknown-key','unknown=alpha']
  ]) checks.push([label,failed(await t.get('producer',label,search({q})+'&'+extra),400,40001)]);
  const empty=await t.get('producer','legal-no-visible',search({q,scope:'channel'}),{arm:true});
  checks.push(['legal-no-visible',empty ? page(empty) && empty.json.data.length===0 && !empty.json.meta.has_next : undefined]);
  record(t,'authQueryAndCacheEnvelope',checks);
  const limited=await t.get('producer','read-tier-exhausted',search({q}),{arm:true});
  if (!limited) return;
  t.values.rateCode=failed(limited,429,42901) ? limited.json.data.code : null;
  const headers=RATE.map(h=>limited.headers[h]);
  t.values.requiredRateHeaders=headers.every(x=>typeof x==='string' && /^\d+$/.test(x)) &&
    positive(Number(headers[0])) && Number(headers[1])===0 && positive(Number(headers[2])) && headers[2]===headers[3];
}

export const CASES = new Map([
  [MIXED,mixed],['literal-filters-unicode',literal],['current-membership-window',membership],
  ['historical-clock-provenance',historical],['search-zero-business-writes',zero],['bad-auth-query-rate',bad]
]);
