import { Blocked, SUMMARY, need, positive } from './backend-io.mjs';
import { delivery } from './backend-ws.mjs';
import { boundaries, runBoundary } from './backend-boundaries.mjs';

async function inbox(c, filter='unread_only=true') {
  const r=await c.http('GET','/api/v2/notifications?'+filter+'&page_size=100');
  c.check(r.status,'inbox status',200);
  c.check(r.json?.code===200 && Array.isArray(r.json?.data),'inbox success',true);
  return r.json.data;
}

async function overlap(c,v) {
  const group=c.field('groupId'), conversation=c.field('conversationId');
  const a=c.actor('a'),b=c.actor('b');
  need(a.userId!==b.userId,'two independent accounts required');
  await c.owner('a'); await c.owner('b');
  c.check((await c.sample()).counts,v.id+' seeded baseline',v.given.start);
  await c.write('POST','/api/v2/posts','b',{content:'B12 isolated mention',mention_user_ids:[a.userId]});
  await c.write('POST','/api/v2/chat/direct-conversations/'+conversation+'/messages','b',{content:'B12 isolated DM'});
  const invite=await c.write('POST','/api/v2/groups/'+group+'/invites','b',{invitee_id:a.userId});
  c.check(positive(invite?.invite_id),'created directed invitation',true);
  c.check((await c.sample()).counts,'after three commits',v.expect.counts[0]);
  const rows=await inbox(c);
  c.check(rows.map(n=>n.type).sort(),'three unread inbox types',[...v.given.unreadNotifications].sort());
  const n=rows.find(n=>n.type==='group_invite' && String(n.resource_id)===String(invite.invite_id));
  c.check(positive(n?.notification_id),'matched persisted invite notification',true);
  await c.write('PUT','/api/v2/notifications/'+n.notification_id+'/read-status','a',{is_read:true});
  c.check((await c.sample()).counts,'after marking only invite notice read',v.expect.counts[1]);
}

async function retention(c,v) {
  const id=c.field('deletedMentionId');
  await c.owner('a');
  const before=await inbox(c,'show_deleted=true');
  need(before.some(n=>n.notification_id===id && n.type==='mention' && [1,true].includes(n.is_read)),
    'missing seeded read/deleted mention');
  const unseen=await inbox(c);
  need(unseen.some(n=>n.type==='mention' && n.actor===null) && unseen.some(n=>n.type==='group_invite'),
    'missing retained inbox rows');
  await c.write('PUT','/api/v2/notifications/'+id+'/restore-status','a');
  const r=await c.sample();
  c.check(r.counts[0],'retained notifications',v.expect.notifications_unread);
  c.check(r.counts[3],'unread mentions',v.expect.mentions_unread);
  const visible=await inbox(c,'show_deleted=false');
  c.check(visible.some(n=>n.notification_id===id && [1,true].includes(n.is_read)),'restored row remains read',true);
  await c.witness(r,{mentionTargetHidden:true,inviteActorBlocked:true,undeliveredMentionRelationPresent:true});
}

async function channel(c,v) {
  const group=c.field('groupId'), user=c.actor('a').userId;
  need(user!==c.actor('manager').userId,'separate fixture group manager required');
  await c.owner('a'); await c.owner('manager');
  const member='/api/v2/groups/'+group+'/members/'+user;
  const initial=await c.sample();
  c.check(initial.counts[2],'visible public and private messages',v.expect.channel_unread[0]);
  await c.write('PATCH',member+'/role','manager',{role:'member'});
  c.check((await c.sample()).counts[2],'after downgrade',v.expect.channel_unread[1]);
  await c.write('DELETE',member,'manager');
  c.check((await c.sample()).counts[2],'after removal',v.expect.channel_unread[2]);
  await c.witness(initial,{mutedMember:true,moderatorRole:true,personalMute:true,ownUnreadPublicMessage:true,
    privateReadCursorMissing:true});
}

async function dmHistory(c,v) {
  const a=c.actor('a').userId, b=c.actor('b').userId;
  need(a!==b,'separate DM fixtures required');
  await c.owner('a'); await c.owner('b');
  const counts=v.expect.dm_unread;
  const read=async idx=>c.check((await c.sample()).counts[1],'DM history phase '+idx,counts[idx]);
  await read(0);
  for(const [actor,id,idx] of [['a',b,1],['b',a,2]]) {
    const path='/api/v2/users/me/blocks/'+id;
    await c.write('POST',path,actor);
    await read(idx);
    await c.write('DELETE',path,actor);
  }
  await c.write('POST','/api/v2/users/me/mutes/'+b,'a');
  await read(3);
  throw new Blocked('four phases observed; removing the listable public profile requires a controlled authority transition');
}

async function wire(c,v) {
  const id=v.id, e=v.expect;
  if(id==='http-bad-input') {
    await c.owner('a');
    const jobs=[];
    for(const [query,body] of [['?user_id=7'],['?unexpected=1'],['?page=1'],['?page_size=10'],['',{}]]) {
      const r=await c.http('GET',SUMMARY+query,'a',body);
      c.error(r,e.status); jobs.push([r,body?{businessWrites:0,receivedBodyBytes:2}:{businessWrites:0}]);
    }
    for(const [r,facts] of jobs) await c.witness(r,facts);
  } else if(id==='readonly-and-errors') {
    await c.owner('a');
    const a=await c.sample(),b=await c.sample();
    c.check(b.counts,'stable isolated reads',a.counts);
    for(const row of [a,b]) await c.witness(row,{businessWrites:0,missingReadCursors:true,noDefaultChannel:true});
  } else if(id==='http-unauthenticated') {
    c.actor('revoked');
    const receipts=[];
    for(const who of [null,'invalid','revoked']) {
      const r=await c.http('GET',SUMMARY,who);
      c.error(r,e.status);
      receipts.push([r,who==='revoked'?{businessWrites:0,revokedSessionConfirmed:true}:{businessWrites:0}]);
    }
    for(const [r,facts] of receipts) await c.witness(r,facts);
  } else if(id==='http-rate-limit') {
    // The server supplies an already filled, isolated bucket; do not generate load.
    const r=await c.http('GET',SUMMARY,null);
    c.error(r,e.status);
    for(const [key,val] of Object.entries(e.requiredHeaders))
      c.check(r.headers[key.toLowerCase()],'rate header '+key,String(val));
    await c.witness(r,{businessWrites:0,readAdmissionBeforeAuth:true,priorAdmissions:100,windowRemainingMs:2200});
  } else if(id==='http-forbidden') {
    const r=await c.http('GET',SUMMARY);
    c.error(r,e.status);
    await c.witness(r,{validSessionTouched:true,suspendedAfterTouch:true,businessWrites:0});
  } else if(id==='http-dependency') {
    const faults=['sessionLookupUnavailable','authorizationUnavailable','counterUnavailable'];
    const sites=faults.map(key=>c.endpoint(c.fixture.faultSites?.[key]));
    const receipts=[];
    for(const s of sites) {
      need(s.backend===c.req.target,'fault site backend mismatch');
      const r=await c.http('GET',SUMMARY,'a',undefined,s);
      c.error(r,e.status); receipts.push(r);
    }
    for(const [i,r] of receipts.entries()) await c.witness(r,{[faults[i]]:true,businessWrites:0});
  } else if(id==='cache-unavailable') {
    const r=await c.sample();
    c.check(r.counts[5],'current moderation count',e.moderation_pending);
    await c.witness(r,{redisUnavailable:true,priorRestrictedSample:true,freshAuthorizedSnapshot:true});
  }
}

async function snapshot(c,v) {
  const conversation=c.field('conversationId');
  await c.owner('a'); await c.owner('b');
  const old=v.expect.allowedCounts[0], current=v.expect.allowedCounts[1];
  c.check((await c.sample()).counts,'snapshot seed',old);
  const reading=c.sample();
  const writing=c.write('POST','/api/v2/chat/direct-conversations/'+conversation+'/messages','b',{content:'B12 atomic DM'});
  const results=await Promise.allSettled([reading,writing]);
  for(const result of results) if(result.status==='rejected') throw result.reason;
  const mid=results[0].value;
  c.check(v.expect.allowedCounts.some(counts=>counts.every((n,i)=>mid.counts[i]===n)),
    'concurrent read matches one complete snapshot',true);
  c.check((await c.sample()).counts,'after DM and inbox commit',current);
  await c.witness(mid,{oneConsistentSnapshot:true,dmAndNotificationSingleTransaction:true,overlappedCommit:true});
}

export async function runCase(c) {
  const v=c.req.case;
  need(c.site.backend===c.req.target,'primary site does not correspond to batch target');
  if(c.req.group==='mode' && v.id==='default') {
    const formal=c.endpoint(c.fixture.formalSite,true);
    need(formal.backend===c.req.target && formal.url.origin!==c.site.url.origin,'separate same-backend formal service required');
    await c.owner('a',formal); await c.owner('a');
    const profile=r=>[r.status,String(r.headers['content-type']??'').split(';')[0],
      r.json?.statusCode??null,r.json?.data?.code??r.json?.code??null,
      r.json?.data && typeof r.json.data==='object' ? Object.keys(r.json.data).sort().join(',') : null];
    const ref=await c.http('GET',SUMMARY,'a',undefined,formal);
    need(ref.status<500 && ref.status!==401 && ref.status!==429 &&
      !Number.isSafeInteger(ref.json?.data?.notifications_unread),'formal route baseline unavailable');
    const actual=await c.http('GET',SUMMARY);
    c.check(profile(actual),'default route matches observed formal HTTP surface',profile(ref));
    for(const site of [formal,c.site]) {
      const legacy=await c.http('GET','/api/v2/notifications?page_size=1','a',undefined,site);
      c.check(legacy.status===200 && legacy.json?.code===200 && Array.isArray(legacy.json?.data),'existing inbox reachable',true);
    }
    await c.witness(actual,{activeOperations:225,summaryRouteRegistered:false});
    return;
  }
  if(c.req.group==='mode' && v.id==='enabled') {
    await c.owner('a'); await c.sample();
    await inbox(c);
    return;
  }
  if(c.req.group!=='http') throw new Blocked('requires the corresponding mode, broker, client, policy or interop adapter');
  if(v.id==='overlap') return overlap(c,v);
  if(v.id==='notification-retention') return retention(c,v);
  if(v.id==='channel-scope') return channel(c,v);
  if(v.id==='dm-history') return dmHistory(c,v);
  if(v.id==='snapshot-consistency') return snapshot(c,v);
  if(v.id==='delivery-isolation') return delivery(c,v.expect);
  if(['http-bad-input','http-unauthenticated','http-rate-limit','http-forbidden','http-dependency','readonly-and-errors','cache-unavailable'].includes(v.id))
    return wire(c,v);
  if(boundaries.has(v.id)) return runBoundary(c,v);
  throw new Blocked('case needs another specialist adapter');
}
