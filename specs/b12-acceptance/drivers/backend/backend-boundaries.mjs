import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Blocked, need } from './backend-io.mjs';

const step = name => ({id:randomUUID(),step:name});

// Same stdin/stdout fixtureAction convention as the client adapter. Only the
// private server config supplies the executable; no command comes from a vector.
async function gate(c, action, request, site=c.site) {
  const argv=c.fixture.fixtureCommand;
  need(Array.isArray(argv) && argv.length && argv.every(x=>typeof x==='string') &&
    isAbsolute(argv[0]),'missing isolated fixture action: '+action);
  const input={...c.req,fixtureAction:action,request:request.id,step:request.step,
    site:site.alias,domain:c.fixture.domain,owner:c.actor('a').userId};
  const acknowledged=await new Promise(resolve=>{
    const child=execFile(argv[0],argv.slice(1),{timeout:3000,killSignal:'SIGKILL',maxBuffer:32768,
      shell:false,windowsHide:true},(err,stdout)=>{
      if(err) return resolve(false);
      try {
        const ack=JSON.parse(stdout);
        resolve(ack.run===input.run && ack.action===action && ack.request===request.id);
      } catch { resolve(false); }
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(input)+'\n');
  });
  c.log.push({fixtureAction:action,forRequest:request.id,site:site.alias,acknowledged});
  need(acknowledged,'isolated fixture unavailable or uncorrelated: '+action);
}

function secondSite(c,key,backend) {
  const s=c.endpoint(c.fixture[key]);
  need(s.backend===backend && s.url.origin!==c.site.url.origin && s.alias!==c.site.alias,
    'distinct pinned '+key+' endpoint required');
  return s;
}

async function moderator(c,v) {
  const other=secondSite(c,'authoritySite','rust');
  need(c.actor('groupOwner').userId!==c.actor('a').userId,'separate group owner required');
  await c.owner('groupOwner'); await c.owner('a',other);
  const e=v.expect.moderation_pending,old=step('held-old'),current=step('after-revoke');
  await gate(c,'arm-old-fill',old);
  const flight=c.sample('a',c.site,old).then(value=>({value}),error=>({error}));
  const held={...old,site:c.site,actor:'a'};
  try {
    await c.witness(held,{sampledPending:e.preRevocation,explicitModerator:true,cacheEnabled:true,
      fillHeld:true,responseHeld:true},'held');
    await gate(c,'commit-moderator-revocation',current);
    const fresh=await c.sample('a',c.site,current);
    await c.witness(fresh,{platformRevocationCommitted:true,accountActive:true,oldFillStillHeld:true,
      oldResponseStillHeld:true,clientRevocationSignalIssued:true});
    c.check(fresh.counts[5],'post-revocation same-instance read',e.newRead);
  } finally {
    try { await gate(c,'release-old-fill',old); } finally { await flight; }
  }
  const result=await flight;
  if(result.error) throw result.error;
  // The released HTTP response can still contain the pre-revocation sample.
  // Only the client adapter can observe whether that stale response was displayed.
  await c.witness(result.value,{oldFillReleased:true,oldResponseReleased:true},undefined,
    {releaseSinceSampleUs:[0,4999999]});
  for(const [site,count] of [[c.site,e.Go1AfterRelease],[other,e.RustAfterRelease]]) {
    const r=await c.sample('a',site,step('after-release'));
    await c.witness(r,{platformModerator:false,accountActive:true});
    c.check(r.counts[5],'after old fill and response release',count);
  }
  const owner=await c.sample('groupOwner',c.site,step('group-owner'));
  await c.witness(owner,{groupOwner:true,allowAll:true,platformModerator:false});
  c.check(owner.counts[5],'group owner with ALLOW_ALL',e.groupOwnerAllowAll);
}

async function invites(c,v) {
  const offsets=[0,1000000,1000001,3000001];
  for(const [i,offset] of offsets.entries()) {
    const req=step('invite-'+offset);
    await gate(c,'arm-invite-'+offset,req);
    const r=await c.sample('a',c.site,req);
    const evidence={dbEvaluationOffsetUs:offset,naturalExpiryOnly:true};
    if(i===0) Object.assign(evidence,{firstExpiryOffsetUs:1000000,secondExpiryOffsetUs:3000000,
      hasOtherRecipient:true,hasPublicCode:true,hasExhausted:true,hasInactiveGroup:true});
    await c.witness(r,evidence);
    c.check(r.counts[4],'pending invitations at DB offset '+offset,v.expect.httpPending[i]);
  }
}

async function ttl(c,v) {
  const e=v.expect;
  let initialCounts;
  for(const [i,offset] of [0,4999,5000].entries()) {
    const req=step('ttl-'+offset);
    await gate(c,'arm-'+req.step,req);
    const r=await c.sample('a',c.site,req);
    const facts={cacheEnabled:true,eligibilityUnchanged:true,noInvites:true,dbEvaluationOffsetMs:offset};
    if(i===0) Object.assign(facts,{cacheHit:false,fillCompletedOffsetMs:v.given.fillCompletesMs});
    else facts.cacheHit=e.cacheHit[i-1];
    await c.witness(r,facts);
    c.check(r.stamp,'sample UTC at '+offset+' ms',e.updated_at[i===2?1:0]);
    if(i===0) initialCounts=r.counts;
    else c.check(r.counts,'unchanged six counts',initialCounts);
  }
}

async function persisted(c,site,ids,label) {
  const r=await c.http('GET','/api/v2/notifications?unread_only=true&page_size=100','a',undefined,site,step(label));
  c.check(r.status,'persisted unread HTTP status',200);
  c.check(r.json?.code===200 && Array.isArray(r.json?.data),'persisted unread response',true);
  c.check(r.json.data.every(n=>n.type==='mention' && [0,false].includes(n.is_read)),
    'all persisted unread rows are unread mentions',true);
  c.check(r.json.data.map(n=>n.notification_id).sort((a,b)=>a-b),'persisted unread IDs',[...ids].sort((a,b)=>a-b));
}

async function partial(c,v) {
  need(c.fixture.disposableWrites===true,'dedicated disposable writes required');
  const writer=c.endpoint(c.fixture.writerSite),authority=secondSite(c,'authoritySite','rust');
  need(writer.backend==='nuxt','Nuxt batch writer required');
  const a=c.field('mentionA'),b=c.field('mentionB');
  need(a!==b,'two distinct seeded mention IDs required');
  await c.owner('a',writer); await c.owner('a',authority);
  const e=v.expect.pairs;
  const pair=(r,name)=>c.check([r.counts[0],r.counts[3]],name,e[name]);
  await persisted(c,authority,[a,b],'seed-inbox');
  for(const [name,hit] of [['Go1Warm',false],['Go1Hit',true]]) {
    const r=await c.sample('a',c.site,step(hit?'warm-hit':'warm-fill'));
    await c.witness(r,{cacheEnabled:true,cacheHit:hit,sharedInvalidationEnabled:true});
    pair(r,name);
  }
  const mutation=async (name,path,body,facts)=>{
    const req=step(name);
    await gate(c,'arm-'+name,req,writer);
    const r=await c.http('PUT',path,'a',body,writer,req);
    await c.witness(r,facts);
    c.check(r.status>=400 && r.status<600,'ordinary mutation reports fixture failure',true);
  };
  await mutation('second-row-failure','/api/v2/notifications/read-status',{notification_ids:[a,b],is_read:true},
    {firstCommittedId:a,secondUncommittedId:b,batchSuccessBroadcasts:0});
  const fresh=await c.sample('a',c.site,step('after-partial'));
  await c.witness(fresh,{sameWarmCacheInstance:true},undefined,{sinceWarmSampleUs:[0,4999999]});
  pair(fresh,'Go1AfterPartial');
  const direct=await c.sample('a',authority,step('rust-authority'));
  await c.witness(direct,{cacheBypassed:true});
  pair(direct,'RustAuthority');
  await mutation('separate-rollback','/api/v2/notifications/'+b+'/read-status',{is_read:true},
    {rolledBackId:b,changedRowsBeforeRollback:1,committedRows:0});
  pair(await c.sample('a',c.site,step('after-rollback')),'afterRollback');
  await persisted(c,authority,[b],'final-inbox');
}

export const boundaries=new Map([['moderator-revoked',moderator],['invite-expiry',invites],
  ['snapshot-ttl',ttl],['partial-commit',partial]]);

export async function runBoundary(c,v) {
  need(typeof c.fixture.domain==='string' && c.fixture.domain.trim() && process.env.B12_BACKEND_AUDIT_DIR,
    'isolated authority domain and per-request read-only observation directory required');
  await c.owner('a');
  await boundaries.get(v.id)(c,v);
}
