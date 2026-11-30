import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { Blocked, need, positive } from './backend-io.mjs';
import { historyPage, errorFrame, CALL_ID } from './call-http.mjs';
import { openCallSocket } from './call-ws.mjs';

const finals = {
  decline: 'declined', cancel:'canceled', callerClose:'canceled', ringDeadline:'missed',
  offerHangup:'disconnected', offerClose:'disconnected', answerHangup:'disconnected',
  answerClose:'disconnected', connectedClose:'disconnected', complete:'completed',
  activeDeadline:'disconnected', busy:'declined', legacy:'declined', replay:'declined'
};
const matrix = Object.keys(finals).slice(0,11);
const okId = value => typeof value==='string' && CALL_ID.test(value);
const terminalWire = ['call_reject','call_cancel','call_hangup','call_timeout'];
const wrongWire = ['error','call_unavailable'];
const offer = 'v=0\r\ns=B22 synthetic offer\r\n';
const answer = 'v=0\r\ns=B22 synthetic answer\r\n';
const WEB_CURSOR_SHA = '54e8390cab67f4409def96a8f8b87547ec8777ee6a59a7aa94328e2733d89bc7';

export function planCalls(ctx) {
  const ids=Object.fromEntries([...Object.keys(finals),'busyAttempt','denied'].map(name=>[name,randomUUID()]));
  const calls={};
  if (positive(ctx.fixture.conversationId)) {
    for(const [name,id] of Object.entries(ids)) calls[name]={id,conversation:ctx.fixture.conversationId};
  }
  return calls;
}
export function fixtureInputs(ctx,calls) {
  const seeded={};
  for(const key of ['active','forbidden','cursor','inside','at','outside']) {
    const value=ctx.fixture.refs?.[key];
    if(okId(value) || Array.isArray(value) && value.length<=50 && value.every(okId)) seeded[key]=value;
  }
  return {calls,seeded};
}
async function withPeers(ctx,log,site,actors,action) {
  need(ctx.fixture.disposableWrites===true, 'dedicated disposable signalling fixture required');
  const all=[];
  try {
    for(const actor of actors) all.push(await openCallSocket(ctx,actor,site,log));
    return await action(...all);
  } finally { for(const peer of all) peer.dispose(); }
}
async function invited(a,b,call) {
  const mark=b.mark();
  a.send('call_invite',call,{mode:'voice'});
  return Boolean(await b.wait(mark,['call_invite'],call));
}
async function signal(from,to,type,call,fields) {
  const mark=to.mark();
  from.send(type,call,fields);
  return Boolean(await to.wait(mark,[type],call));
}
async function rejected(peer,type,call,fields) {
  const mark=peer.mark();
  peer.send(type,call,fields);
  return Boolean(await peer.wait(mark,wrongWire,call));
}

async function terminal(ctx,log,call,name,site,watch) {
  if(name==='activeDeadline')need(watch.available('redis-clock'),'active deadline clock witness missing');
  const connected=['connectedClose','complete'].includes(name);
  const offered=connected||name.startsWith('answer');
  const accepted=offered||name.startsWith('offer')||name==='activeDeadline';
  return withPeers(ctx,log,site,['a','b'],async(a,b)=>{
    if(!await invited(a,b,call)) return false;
    if(accepted && !await signal(b,a,'call_accept',call)) return false;
    if(offered && !await signal(a,b,'call_sdp_offer',call,{sdp:offer})) return false;
    if(connected && !await signal(b,a,'call_sdp_answer',call,{sdp:answer})) return false;
    if(['decline','legacy','replay'].includes(name)) return signal(b,a,'call_reject',call);
    if(name==='cancel') return signal(a,b,'call_cancel',call);
    if(name==='callerClose') {
      const mark=b.mark(); a.close();
      return Boolean(await b.wait(mark,['call_cancel'],call));
    }
    if(name==='ringDeadline'||name==='activeDeadline') {
      const mark=b.mark();
      if(name==='activeDeadline') {
        need(await watch.checkpoint('redis-clock','active-deadline-fixture',{call}), 'active deadline timing facility missing');
      }
      const max=ctx.fixture.deadlineObserveMs ?? 45000;
      need(Number.isSafeInteger(max)&&max>=500&&max<=180000,'invalid bounded deadline observation');
      return Boolean(await b.wait(mark,name==='ringDeadline'?['call_timeout']:['call_hangup'],call,max));
    }
    if(name.endsWith('Close')) {
      const mark=b.mark(); a.close();
      return Boolean(await b.wait(mark,['call_hangup'],call));
    }
    return signal(a,b,'call_hangup',call);
  });
}
async function waitHistory(ctx,actor,site,ids,unavailableIsBlocked=true) {
  await ctx.owner(actor,site);
  const until=Date.now()+12000;
  for (;;) {
    const r=await ctx.history(actor,site,{limit:50});
    const rows=historyPage(r);
    if (!rows) {
      if(unavailableIsBlocked && r.status===503) throw new Blocked('candidate history unavailable');
      return null;
    }
    if (ids.every(id=>rows.some(row=>row.call_id===id))) return rows;
    if(Date.now()>=until) return rows;
    await pause(350);
  }
}
function exactRows(rows,call,name,ctx,actor) {
  if(!rows) return false;
  const matched=rows.filter(row=>row.call_id===call.id);
  const row=matched[0];
  const mustAnswer=name.startsWith('offer')||name.startsWith('answer')||
    ['connectedClose','complete','activeDeadline'].includes(name);
  return matched.length===1 && row.outcome===finals[name] && row.conversation_id===call.conversation &&
    row.peer_id===ctx.actor(actor==='a'?'b':'a').userId && row.direction===(actor==='a'?'outgoing':'incoming') &&
    row.mode==='voice' && (row.answered_at!==null)===mustAnswer;
}

async function participant(ctx,log,calls,watch,set) {
  need(calls.busy && ctx.actor('a').userId!==ctx.actor('b').userId,'participant fixture missing');
  need(!['a','b'].some(a=>ctx.actor(a).userId===ctx.actor('outsider').userId),'distinct outsider required');
  await withPeers(ctx,log,ctx.site,['a','b','outsider'],async(a,b,outsider)=>{
    const admitted=await invited(a,b,calls.busy);
    if (!admitted) {set('ws','busyAndDeniedAdmissions',false);return;}
    const mark=a.mark();
    a.send('call_invite',calls.busyAttempt,{mode:'voice'});
    const busy=Boolean(await a.wait(mark,['call_busy'],calls.busyAttempt));
    const denied=await rejected(outsider,'call_invite',calls.denied,{mode:'voice'});
    set('ws','busyAndDeniedAdmissions',busy&&denied);
    await ctx.owner('a');
    const pending=historyPage(await ctx.history('a'));
    const decline=await signal(b,a,'call_reject',calls.busy);
    const out=await waitHistory(ctx,'a',ctx.site,[calls.busy.id]);
    const incoming=await waitHistory(ctx,'b',ctx.site,[calls.busy.id]);
    await ctx.owner('outsider');
    const stranger=historyPage(await ctx.history('outsider',ctx.site,{limit:50}));
    const refs=ctx.fixture.refs?.forbidden;
    const revokedActor=ctx.fixture.revokedActor;
    need(Array.isArray(refs)&&refs.length>0&&refs.every(okId)&&typeof revokedActor==='string',
      'seeded prior records and currently unauthorized participant required');
    await ctx.owner(revokedActor);
    const revoked=historyPage(await ctx.history(revokedActor,ctx.site,{limit:50}));
    const forbidden=[calls.busyAttempt.id,calls.denied.id,...refs];
    set('http','participantProjectionMatrix',Boolean(pending&&decline&&
      !pending.some(row=>row.call_id===calls.busy.id)&&exactRows(out,calls.busy,'busy',ctx,'a')&&
      exactRows(incoming,calls.busy,'busy',ctx,'b')&&stranger&&revoked&&
      !stranger.some(row=>row.call_id===calls.busy.id)&&!revoked.some(row=>refs.includes(row.call_id))&&
      !out.some(row=>forbidden.includes(row.call_id))&&!incoming.some(row=>forbidden.includes(row.call_id))));
  });
}

async function cursor(ctx,producer,consumer) {
  const ids=ctx.fixture.refs?.cursor;
  need(Array.isArray(ids)&&ids.length>=2&&ids.length<=50&&ids.every(okId)&&new Set(ids).size===ids.length,
    'dedicated equal-time cursor fixture missing');
  await ctx.owner('a',producer);
  await ctx.owner('a',consumer);
  const first=await ctx.history('a',producer,{limit:1});
  const firstRows=historyPage(first);
  if(!firstRows || firstRows.length!==1) return false;
  const ordered=[...ids].sort().reverse();
  const at=firstRows[0].ended_at;
  if(firstRows[0].call_id!==ordered[0]) return false;
  const read=async params=>ctx.history('a',consumer,{limit:ordered.length,...params});
  let next;
  if(ctx.batch.target.includes('->')){
    let continuePage;
    try {
      const module=new URL('../search/continue-page.mjs',import.meta.url);
      need(createHash('sha256').update(await readFile(module)).digest('hex')===WEB_CURSOR_SHA,'Web cursor module differs from fixed bundle');
      ({continuePage}=await import(module.href));
    }
    catch {throw new Blocked('pinned Web cursor module unavailable');}
    let actual;
    try {
      await continuePage('call',{...ctx.batch,actor:'a'},ctx.continuation(first,'a'),
        async original=>{
          actual=await read(original);
          return ctx.continuation(actual,'a');
        });
      next=actual;
    } catch (error) {
      if(error.name==='CursorMismatch'||error.constructor?.name==='CursorMismatch') return false;
      throw error;
    }
  } else {
    const before=first.json.meta.next_before;
    if(first.json.meta.has_next!==true||!before||before.before_at!==at||before.before_call_id!==ordered[0]) return false;
    next=await read(before);
  }
  const second=historyPage(next);
  if(first.json.meta.next_before?.before_at!==at||first.json.meta.next_before?.before_call_id!==ordered[0]||
      !second)return false;
  const page = second.slice(0,ordered.length-1);
  return page.length===ordered.length-1&&page.every((row,i)=>row.ended_at===at&&row.call_id===ordered[i+1]);
}

async function mapping(ctx,log,calls,watch,set) {
  const parts=ctx.batch.target.split('->');
  const consumer=parts.length===2?ctx.endpoint(ctx.fixture.consumerSite):ctx.site;
  need(consumer.backend===parts.at(-1),'cursor consumer deployment differs');
  let sorted;
  try {sorted=await cursor(ctx,ctx.site,consumer);}
  catch(error){if(!(error instanceof Blocked))throw error;}
  need(calls.decline,'terminal mapping conversation missing');
  const outcomes=new Map();
  for(const name of matrix){
    try {outcomes.set(name,await terminal(ctx,log,calls[name],name,ctx.site,watch));}
    catch(error){if(!(error instanceof Blocked))throw error;}
  }
  let wrong;
  try {
    wrong=await withPeers(ctx,log,ctx.site,['a','b','a'],async(a,b,unbound)=>{
      const call=calls.busy;
      if(!await invited(a,b,call)||!await signal(b,a,'call_accept',call))return false;
      const reject=await rejected(unbound,'call_hangup',call);
      return await signal(a,b,'call_hangup',call)&&reject;
    });
  } catch(error){if(!(error instanceof Blocked))throw error;}
  if([...outcomes.values()].includes(false)||wrong===false)set('ws','legalAndIllegalActionMatrix',false);
  else if(outcomes.size===matrix.length&&wrong===true)set('ws','legalAndIllegalActionMatrix',true);
  const rows=await waitHistory(ctx,'a',consumer,matrix.filter(name=>outcomes.get(name)).map(name=>calls[name].id));
  const historyOK=Boolean(rows)&&matrix.filter(name=>outcomes.get(name)).every(name=>exactRows(rows,calls[name],name,ctx,'a'));
  if(!historyOK||sorted===false)set('http','outcomesAndCursorOrder',false);
  else if(outcomes.size===matrix.length&&sorted===true)set('http','outcomesAndCursorOrder',true);
}

async function replay(ctx,log,calls,watch,set) {
  const consumer=ctx.batch.target.includes('->')?ctx.endpoint(ctx.fixture.consumerSite):ctx.site;
  need(consumer.backend===ctx.batch.target.split('->').at(-1)&&calls.replay,'missing terminal consumer or conversation');
  const call=calls.replay;
  await withPeers(ctx,log,ctx.site,['a','b','a'],async(a,b,unbound)=>{
    if (!await invited(a,b,call)) {set('http','oneHistoryRow',false);return;}
    const deadline=await watch.checkpoint('fault-control','unbound-at-deadline',{call});
    if(deadline){
      const deny=await rejected(unbound,'call_cancel',call);
      if(!deny)set('ws','unboundAtDeadlineNoTerminal',false);
      else if(await watch.checkpoint('redis-state','unbound-no-terminal',{call}))set('ws','unboundAtDeadlineNoTerminal',true);
    }
    const recovery=await watch.checkpoint('fault-control','release-producer-consumer-recovery',{call});
    if(!deadline) await signal(b,a,'call_reject',call);
    const rows=await waitHistory(ctx,'a',consumer,[call.id]);
    if(recovery) set('http','oneHistoryRow',Boolean(rows)&&rows.filter(row=>row.call_id===call.id).length===1);
  });
}

async function retention(ctx,log,calls,watch,set) {
  const refs=ctx.fixture.refs??{};
  need(['inside','at','outside'].every(key=>okId(refs[key]))&&new Set([refs.inside,refs.at,refs.outside]).size===3,
    'distinct Oracle retention fixture rows required');
  await ctx.owner('a');
  const first=await ctx.history('a',ctx.site,{limit:50});
  const rows=historyPage(first);
  const window=Boolean(rows)&&rows.some(row=>row.call_id===refs.inside)&&
    !rows.some(row=>[refs.at,refs.outside].includes(row.call_id));
  if(!window){set('http','readAndRevocationWindow',false);return;}
  const page=await ctx.history('a',ctx.site,{limit:1});
  const before=page.json?.meta?.next_before;
  need(historyPage(page)&&page.json.meta.has_next===true&&before,'fresh revocation control cursor unavailable');
  const seeded=fixtureInputs(ctx,{}).seeded;
  if(await watch.checkpoint('oracle-transaction','revocation-committed',{producerRequest:page.id,refs:seeded})){
    const after=historyPage(await ctx.history('a',ctx.site,{limit:50,...before}));
    const full=historyPage(await ctx.history('a',ctx.site,{limit:50}));
    set('http','readAndRevocationWindow',Boolean(after&&full&&
      ![...after,...full].some(row=>[refs.inside,...refs.forbidden??[]].includes(row.call_id))));
  }
}

async function readiness(ctx,log,calls,watch,set) {
  try {
    const old=ctx.endpoint(ctx.fixture.legacySite);
    need(old.backend===ctx.site.backend&&calls.legacy,'isolated legacy lane unavailable');
    await ctx.owner('a',old);
    const ice=await ctx.ice('a',old);
    const normal=await terminal(ctx,log,calls.legacy,'legacy',old,watch);
    set('ws','legacyIceAndSignaling',ice.status===200&&ice.json?.code===200&&normal);
  } catch(error){if(!(error instanceof Blocked))throw error;}

  const broken=ctx.endpoint(ctx.fixture.incompleteSite);
  need(broken.backend===ctx.site.backend,'incomplete lane belongs to another stack');
  await ctx.owner('a',broken);
  const noAuth=await ctx.history(null);
  const invalid=await ctx.history('invalid');
  const missing=await ctx.history('a',broken);
  const base=errorFrame(noAuth,401)&&errorFrame(invalid,401)&&errorFrame(missing,503);
  if(!base){set('http','readinessAndRateEnvelope',false);return;}
  const rateSite=ctx.endpoint(ctx.fixture.rateSite);
  need(rateSite.backend===ctx.site.backend,'rate lane belongs to another stack');
  if(!await watch.checkpoint('rate-control','isolated-read-tier-saturated',{backend:rateSite.backend}))return;
  const limited=await ctx.history('a',rateSite);
  const keys=['ratelimit-limit','ratelimit-remaining','ratelimit-reset','retry-after'];
  set('http','readinessAndRateEnvelope',errorFrame(limited,429)&&keys.every(key=>/^\d+$/.test(limited.headers[key]??''))&&
    Number(limited.headers['retry-after'])>0&&Number(limited.headers['ratelimit-remaining'])===0);
}

export const scenarios = {
 'participant-call-history':participant,
 'terminal-mapping-and-order':mapping,
 'terminal-replay-unknown-commit':replay,
 'call-retention-and-revocation':retention,
 'call-readiness-zero-and-rate':readiness
};
