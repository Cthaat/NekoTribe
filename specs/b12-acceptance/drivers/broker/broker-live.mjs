import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Blocked, need, positive } from '../backend/backend-io.mjs';

const kinds = {
  'summary-self':'unread_summary_invalidated', 'direct-matches':'direct_message',
  'direct-delete-matches':'direct_message_deleted', 'chat-matches':'chat_message'
};

function watch(ws, owner, room, capture) {
  const state = {welcome:false, connected:false, joined:false, lost:false, instance:null};
  ws.on('error', () => {state.lost=true;});
  ws.on('close', () => {state.lost=true;});
  ws.on('message', bytes => {
    let m;
    try {m=JSON.parse(bytes.toString());} catch {state.lost=true; return;}
    if (m?.type !== 'system_notification') {capture(m); return;}
    const d=m.data;
    if (d?.user_id===owner && d.session_id) state.welcome=true;
    if (d?.code==='realtime_status' && d.user_id===owner) {
      if (state.connected && d.remote_events!=='connected') state.lost=true;
      state.connected=d.remote_events==='connected' && typeof d.server_id==='string' && !!d.server_id;
      if (state.instance && state.instance!==d.server_id) state.lost=true;
      state.instance=d.server_id;
    }
    if (room && d?.code==='chat_channel_ready' && d.channel_id===room && d.room==='chat:channel:'+room) state.joined=true;
  });
  return state;
}
async function ready(predicate,label) {
  for(let n=0;n<60 && !predicate();n++) await pause(100);
  need(predicate(),label);
}
const sameKeys=(o,keys)=>o && typeof o==='object' && Object.keys(o).sort().join(',')===keys;
function shape(m,kind,scope) {
  const d=m.data;
  const validClock=Number.isSafeInteger(m.timestamp) && m.timestamp>=0;
  if (kind==='unread_summary_invalidated') return {id:0,valid:validClock &&
    sameKeys(m,'data,timestamp,type') && sameKeys(d,'server_id') && typeof d.server_id==='string' && !!d.server_id};
  if (kind==='direct_message') return {id:d?.direct_message?.message_id,valid:validClock && d?.conversation_id===scope &&
    d?.direct_message?.conversation_id===scope && positive(d?.direct_message?.message_id)};
  if (kind==='direct_message_deleted') return {id:d?.message_id,valid:validClock &&
    d?.conversation_id===scope && positive(d?.message_id) && typeof d?.server_id==='string' && !!d.server_id &&
    sameKeys(d,'conversation_id,message_id,server_id')};
  return {id:d?.message?.message_id??d?.message_id,valid:validClock && d?.channel_id===scope &&
    (m.room==null || m.room==='chat:channel:'+scope),nullRoom:m.room===null};
}

export async function observe(c) {
  const id=c.req.case.id,kind=kinds[id];
  need(kind,'frozen vector requires input outside normal product operations');
  const a=c.actor('a'), device=c.actor('device'), b=id==='summary-self'?null:c.actor('b');
  const remote=c.endpoint(c.fixture.peerSite);
  need(c.site.backend===c.req.target && remote.backend===c.req.target && remote.url.origin!==c.site.url.origin &&
    a.userId===device.userId && a.token!==device.token && (!b || a.userId!==b.userId) &&
    c.fixture.quietExclusive===true && c.fixture.disposableWrites===true,'dedicated two-instance same-target fixture required');
  await c.owner('a'); await c.owner('device',remote); if (b) await c.owner('b');
  const sessions='/api/v2/auth/sessions?page_size=100';
  const own=await c.http('GET',sessions,'a'), peer=await c.http('GET',sessions,'device',undefined,remote);
  const second=peer.json?.data?.find?.(s=>s.is_current===true)?.session_id;
  need(own.status===200 && peer.status===200 && typeof second==='string' && second.length>0 &&
    own.json?.data?.some?.(s=>s.is_current===false && s.session_id===second),'two distinct owner sessions required');
  const room=id==='chat-matches'?c.field('channelId'):0;
  const dm=id.startsWith('direct-')?c.field('conversationId'):0;
  const direct='/api/v2/chat/direct-conversations/'+dm+'/messages';
  const note=id==='summary-self'?c.field('notificationId'):0;
  if (note) {
    const unread=await c.http('GET','/api/v2/notifications?unread_only=true&page_size=100','a');
    need(unread.status===200 && unread.json?.data?.some(n=>n.notification_id===note),'dedicated unread notification required');
  }
  if (room) {
    const path='/api/v2/chat/groups/'+c.field('groupId')+'/channels';
    for (const [name,site] of [['a',c.site],['device',remote],['b',c.site]]) {
      const r=await c.http('GET',path,name,undefined,site);
      need(r.status===200 && r.json?.data?.some(row=>row.channel_id===room),'room membership and visibility required before observing');
    }
  }
  if (dm) {
    for (const [name,site] of [['a',c.site],['b',c.site]]) {
      const r=await c.http('GET','/api/v2/chat/direct-conversations?page_size=100',name,undefined,site);
      need(r.status===200 && r.json?.data?.some(row=>row.conversation_id===dm &&
        row.participant?.user_id===(name==='a'?b.userId:a.userId)),'dedicated A/B direct conversation required');
    }
  }
  let expected=0;
  const require=createRequire(resolve(c.req.checkouts,'nuxt/package.json'));
  let WS,Redis;
  try {WS=require('ws'); Redis=require('ioredis');} catch {throw new Blocked('pinned websocket/Redis client unavailable');}
  const redisUrl=process.env.B12_BROKER_READONLY_URL;
  need(redisUrl && c.fixture.readonlyRedisAcl===true,'isolated subscriber-only Redis credential required');
  const channel=room?'ws:chat:channel:'+room:'ws:user:'+a.userId;
  const redis=new Redis(redisUrl,{lazyConnect:true,enableReadyCheck:false,enableOfflineQueue:false,
    retryStrategy:()=>null,maxRetriesPerRequest:0,connectTimeout:4000,commandTimeout:5000});
  const sockets=[], states=[], streams=[[],[],[]];
  let armed=false, interrupted=false, overflow=false;
  redis.on('error',()=>{interrupted=true;});
  redis.on('close',()=>{interrupted=true;});
  function capture(i,m) {
    if (!armed || m?.type!==kind) return;
    if(streams[i].length>=32) {overflow=true; return;}
    streams[i].push({...shape(m,kind,dm||room),timestamp:m.timestamp,server:m.data?.server_id});
  }
  redis.on('message',(ch,raw)=>{
    if (ch!==channel || !armed) return;
    try {capture(0,JSON.parse(raw));} catch {interrupted=true;}
  });
  try {
    try {
      await redis.connect();
      need(await redis.subscribe(channel)===1,'exact-channel Redis SUBSCRIBE acknowledgement missing');
    } catch {throw new Blocked('read-only broker subscription unavailable');}
    for(const [i,name,site] of [[1,'a',c.site],[2,'device',remote]]) {
      const url=new URL('/_ws',site.url); url.protocol=url.protocol==='https:'?'wss:':'ws:';
      const ws=new WS(url,{headers:{Authorization:'Bearer '+c.actor(name).token},origin:site.url.origin,
        followRedirects:false,handshakeTimeout:5000,maxPayload:262144,perMessageDeflate:false});
      sockets.push(ws); states.push(watch(ws,a.userId,room,m=>capture(i,m)));
    }
    await ready(()=>states.every(s=>s.welcome && s.connected && !s.lost),'both owner sockets require authenticated welcome and connected status');
    need(states[0].instance!==states[1].instance,'distinct actual instance identities required');
    if (room) {
      for(const ws of sockets) ws.send(JSON.stringify({type:'chat_join_channel',data:{channelId:room}}));
      await ready(()=>states.every(s=>s.joined),'both authorized room-ready acknowledgements required');
    }
    c.log.push({redisSubscribed:true,socketReady:states.map(s=>s.connected),distinctInstances:true,
      roomReady:room?states.map(s=>s.joined):null});
    if (id==='direct-delete-matches') {
      const own=await c.write('POST',direct,'b',{content:'B12 disposable '+randomUUID()});
      need(positive(own?.message_id),'own disposable direct message was not created');
      expected=own.message_id;
    }
    const t0=Date.now(); armed=true;
    if (note) await c.write('PUT','/api/v2/notifications/'+note+'/read-status','a',{is_read:true});
    else if(id==='direct-delete-matches') await c.write('DELETE',direct+'/'+expected,'b');
    else {
      const item=await c.write('POST',room?'/api/v2/chat/channels/'+room+'/messages':direct,'b',
        {content:'B12 isolated '+randomUUID()});
      need(positive(item?.message_id),'committed message identity unavailable'); expected=item.message_id;
    }
    await pause(2500); armed=false;
    need(!overflow && !interrupted && states.every(s=>s.connected && !s.lost),'observation interrupted or buffer exceeded');
    const sets=streams.map(rows=>rows.filter(x=>x.id===expected));
    const deltas=sets.map(s=>s.length);
    c.log.push({observedMs:Date.now()-t0,postCommitWindowMs:2500,candidateFrames:streams.map(s=>s.length),
      matchingFrames:deltas,stages:['redis','origin-owner','peer-owner']});
    c.check(deltas,'one publication and one delivery per owner socket',[1,1,1]);
    const [broker,local,peer]=sets.map(s=>s[0]);
    c.check(sets.every(s=>s[0].valid),'matching frames validate on all three paths',true);
    if(note || id==='direct-delete-matches')
      c.check([broker,local,peer].every(m=>m.server===states[0].instance),'source matches local ready instance',true);
    c.check(local.timestamp===broker.timestamp && peer.timestamp===broker.timestamp,'same emitted event on both sockets',true);
    c.log.push({sameInstanceDuplicates:Math.max(0,deltas[1]-1),internalEchoBranch:'unobserved',
      scope:'real product semantics, dynamic IDs and clock'});
    if(room && !broker.nullRoom) throw new Blocked('room delivery observed; broker did not emit literal null room');
    if(id==='direct-matches') throw new Blocked('matching real conversation observed; no byte-level witness for the frozen decimal form and zero clock');
  } finally {armed=false; redis.disconnect(); for(const ws of sockets) ws.terminate();}
}
