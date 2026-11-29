import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Blocked, Failed, need } from './backend-io.mjs';

function socket(ctx, WS, site, actor) {
  const account=ctx.actor(actor);
  const url = new URL('/_ws',site.url);
  url.protocol = url.protocol==='https:'?'wss:':'ws:';
  const ws = new WS(url, {headers:{Authorization:'Bearer '+account.token}, origin:site.url.origin,
    followRedirects:false, handshakeTimeout:5000, maxPayload:262144, perMessageDeflate:false});
  const state={welcome:false,connected:false,closed:false,hints:0,issue:null};
  ws.on('error',()=>{state.issue='transport';});
  ws.on('close',()=>{state.closed=true;});
  ws.on('message',raw=>{
    let m;
    try { m=JSON.parse(raw.toString()); } catch {state.issue='malformed';return;}
    if(m?.type==='system_notification') {
      if(m.data?.session_id && m.data.user_id===account.userId) state.welcome=true;
      if(m.data?.code==='realtime_status') {
        state.connected=m.data.user_id===account.userId && m.data.remote_events==='connected';
      }
    } else if(m?.type==='unread_summary_invalidated') {
      state.hints++;
      if(Object.keys(m).sort().join(',')!=='data,timestamp,type' ||
        !Number.isSafeInteger(m.timestamp) || m.timestamp<0 || !m.data ||
        Object.keys(m.data).join(',')!=='server_id' || typeof m.data.server_id!=='string' || !m.data.server_id.trim()) state.issue='invalid-hint';
    }
  });
  return {state,ws};
}

export async function delivery(ctx, expect) {
  const sites=[ctx.site,ctx.endpoint(ctx.fixture.peerSite),ctx.endpoint(ctx.fixture.otherSite)];
  const names=['a','device','b'];
  const [a,device,b]=names.map(n=>ctx.actor(n));
  need(a.userId===device.userId && a.token!==device.token && a.userId!==b.userId,'two owner devices and a separate account required');
  need(new Set(sites.map(s=>s.url.origin)).size===3,'three distinct isolated service origins required');
  const note=ctx.field('notificationId');
  need(ctx.fixture.disposableWrites===true,'dedicated mutable fixture required');
  for(let i=0;i<3;i++) await ctx.owner(names[i],sites[i]);
  const sessions=await ctx.http('GET','/api/v2/auth/sessions?page_size=100','device',undefined,sites[1]);
  const current=sessions.json?.data?.find?.(s=>s.is_current===true);
  const own=await ctx.http('GET','/api/v2/auth/sessions?page_size=100','a');
  need(current && /^[A-Za-z0-9_-]{1,128}$/.test(current.session_id) &&
    own.json?.data?.some?.(s=>s.session_id===current.session_id && s.is_current===false),
    'dedicated second session must be visible to its owner and distinct from primary');
  const before=await ctx.sample();
  const unread=await ctx.http('GET','/api/v2/notifications?unread_only=true&page_size=100','a');
  need(unread.status===200 && unread.json?.data?.some?.(n=>n.notification_id===note),'one seeded unread notification required');
  let WS;
  try { WS=createRequire(resolve(ctx.req.checkouts,'nuxt/package.json'))('ws'); }
  catch { throw new Blocked('missing ws dependency in pinned Nuxt checkout'); }
  const peers=[];
  try {
    for(let i=0;i<3;i++) peers.push(socket(ctx,WS,sites[i],names[i]));
    for(let i=0;i<60 && !peers.every(p=>p.state.welcome&&p.state.connected);i++) await pause(100);
    ctx.log.push({wsReady:peers.map(p=>p.state.welcome&&p.state.connected)});
    need(peers.every(p=>p.state.welcome&&p.state.connected),'owner welcome and healthy broker subscriptions required');
    async function interval(read, first) {
      const base=peers.map(p=>p.state.hints);
      await ctx.write('PUT','/api/v2/notifications/'+note+'/read-status','a',{is_read:read});
      // Observe the entire bounded window for duplicates and foreign deliveries.
      await pause(2500);
      const delta=peers.map((p,i)=>p.state.hints-base[i]);
      ctx.check(delta,first?'first deliveries':'post-revocation deliveries',
        first?expect.firstHintDeliveries:expect.secondHintDeliveries);
      ctx.check(peers.every(p=>p.state.issue!=='invalid-hint'&&p.state.issue!=='malformed'),'valid wire on all peers',true);
      ctx.check(peers[0].state.connected&&!peers[0].state.closed&&!peers[0].state.issue&&
        peers[2].state.connected&&!peers[2].state.closed&&!peers[2].state.issue,'control sockets remain live',true);
      const next=await ctx.sample();
      ctx.check(next.counts[0],'HTTP reconciliation after committed read flag',before.counts[0]-(read?1:0));
      if(first) {
        ctx.check((await ctx.sample('device',sites[1])).counts,'second device HTTP reconciliation',next.counts);
      }
    }
    await interval(true,true);
    await ctx.write('DELETE','/api/v2/auth/sessions/'+current.session_id,'a');
    await interval(false,false);
    ctx.check(peers[1].state.closed,'revoked device socket closed',true);
    ctx.error(await ctx.http('GET','/api/v2/sync/unread-summary','device',undefined,sites[1]),401);
    throw new Blocked('owner delivery and reconciliation observed; client spoof and broker publication counts require broker adapter');
  } finally {
    for(const p of peers) p.ws.terminate();
  }
}
