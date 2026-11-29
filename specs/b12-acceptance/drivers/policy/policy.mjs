import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { Observer, Blocked, Failed, need, COUNTS, SUMMARY } from '../backend/backend-io.mjs';

const CASE = 'two-instances-atomic-revocation';
const stacks = ['nuxt', 'go', 'rust'];
const pin = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const alias = v => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v);
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const ms = v => Number.isSafeInteger(v) && v > 0;
const version = v => Number.isSafeInteger(v) && v >= 1;
const steps = [];
const lists = {granted:['a','keeper'], subset:['keeper'], empty:[],
  outside:['a','b'], missing:null, restored:['a','keeper']};
const phases = [
  ['granted', {a: 2, keeper: 2, b: 0}],
  ['subset', {a: 0, keeper: 2, b: 0}],
  ['empty', {a: 0, keeper: 0, b: 0}],
  ['outside', {a: null, b: null}],
  ['missing', {a: null}],
  ['restored', {a: 2, keeper: 2, b: 0}],
];

async function jsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Blocked('private configuration unavailable'); }
}
async function receipt(dir, id, waitMs) {
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    try { return JSON.parse(await readFile(join(dir, id + '.json'), 'utf8')); }
    catch (e) {
      if (e.code !== 'ENOENT') throw new Blocked('unreadable or incomplete deployment receipt');
      await pause(100);
    }
  }
  throw new Blocked('deployment receipt unavailable before deadline');
}
function bind(r, keys) {
  need(r && Object.entries(keys).every(([k,v]) => r[k] === v), 'unbound deployment receipt');
}
function asserted(ok, description) {
  if (!ok) throw new Failed(description);
}

async function rotate(ctx, ctrl, nodes, phase, previous, fixtureVersion, ceiling) {
  const nonce = randomUUID();
  const key = {run:ctx.req.run, target:ctx.req.target, case:CASE, phase, nonce};
  const sentAt = Date.now();
  // Only a rendezvous in the private batch mailbox. The deployment owns the lease and switch.
  try {
    await writeFile(join(ctrl, 'requests', nonce + '.json'),
      JSON.stringify({...key, previous, sites:nodes.map(n=>n.alias)}), {flag:'wx',mode:0o600});
  } catch { throw new Blocked('isolated rotation mailbox unavailable'); }
  const r = await receipt(join(ctrl,'receipts'), nonce, 15000);
  bind(r, key);
  need(r.available === true, 'operator capability, isolation or rotation permission unavailable');
  need(version(r.version) && ms(r.committedAt) && r.committedAt >= sentAt &&
    r.committedAt <= Date.now() && r.previous === previous, 'rotation revision or clock unverified');
  need(r.version > previous && r.atomic === true && r.isolatedLease === true &&
    r.sharedSource === true && r.stableUntilNext === true && r.automaticCleanup === true,
    'single atomic source, exclusive lease and cleanup required');
  need(digest(r.fixtureVersion) && digest(r.ceilingDigest) &&
    (!fixtureVersion || fixtureVersion === r.fixtureVersion) &&
    (!ceiling || ceiling === r.ceilingDigest) && r.pendingCases === 2 &&
    r.accountsUnchanged === true && r.rolesVerified === true && r.allowAll === true,
    'stable account, ceiling, group roles, ALLOW_ALL and pending-case fixture required');
  const ids = names => names.map(name=>ctx.actor(name).userId).sort((a,b)=>a-b);
  const members = lists[phase];
  const sameIds = (actual, expected) => Array.isArray(actual) &&
    JSON.stringify([...actual].sort((a,b)=>a-b))===JSON.stringify(ids(expected));
  need(sameIds(r.ceilingIds,['a','keeper']) && r.groupOwnerId===ctx.actor('b').userId &&
    (members===null ? r.fileState==='missing' && r.liveIds===null :
      r.fileState==='present' && sameIds(r.liveIds,members)), 'actual rotation contents or authority fixture unconfirmed');
  steps.push({phase,nonce,previous,version:r.version,sentAt,committedAt:r.committedAt,
    receiptAt:Date.now(),ceilingActors:['a','keeper'],liveActors:members,fileState:r.fileState,
    groupOwner:'b',allowAll:true,pendingCases:r.pendingCases,fixtureVersion:r.fixtureVersion,ceilingDigest:r.ceilingDigest});
  return r;
}

async function readOwner(ctx, site, actor, count, grant, audit, boots) {
  const response = await ctx.http('GET',SUMMARY,actor,undefined,site,{step:grant.nonce});
  if ([401,429].includes(response.status)) throw new Blocked('session or Read admission unavailable');
  const exchange = steps[response.phase];
  const w = await receipt(audit, response.id, 3000);
  bind(w,{request:response.id,run:ctx.req.run,case:CASE,target:ctx.req.target,site:site.alias,
    head:site.head,tree:site.tree,nonce:grant.nonce});
  need(alias(w.instance) && version(w.version) && ms(w.visibleAt) && ms(w.receivedAt) &&
    exchange?.request===response.id && w.receivedAt >= exchange.start && w.receivedAt <= exchange.end &&
    w.visibleAt <= w.receivedAt && w.receivedAt >= grant.committedAt &&
    digest(w.bootDigest) && w.dependenciesHealthy === true && w.ownerId === ctx.actor(actor).userId && w.fixtureVersion === grant.fixtureVersion &&
    w.ceilingDigest === grant.ceilingDigest && w.authorityChecked === true,
    'per-request route, authority, account, time or fixture not witnessed');
  steps.push({phase:grant.phase,actor,site:site.alias,instance:w.instance,backend:site.backend,
    head:site.head,tree:site.tree,request:response.id,receivedAt:w.receivedAt,visibleAt:w.visibleAt,
    bootDigest:w.bootDigest,observedVersion:w.version,expectedVersion:grant.version,status:response.status});
  // An instance actually reaching a different revision after commit is an observed discrepancy.
  asserted(w.instance === site.instance, 'request served by a different instance');
  asserted(w.version === grant.version && w.visibleAt >= grant.committedAt, 'stale policy version after commit');
  const boot=boots.get(site.alias);
  asserted(!boot || boot===w.bootDigest, 'instance restarted during policy-only rotation');
  boots.set(site.alias,w.bootDigest);
  const expectedDecision=count===null ? (grant.phase==='outside'?'outside-ceiling':'missing-source') :
    (count===2?'eligible':'ordinary');
  need(['outside-ceiling','missing-source','eligible','ordinary'].includes(w.policyDecision),
    'actual policy decision unavailable');
  steps.push({requestId:response.id,decision:w.policyDecision,expectedDecision});
  asserted(w.policyDecision===expectedDecision, 'authority decision differs from rotated fixture');
  if (count === null) {
    ctx.error(response,503);
    asserted(!/(ORA-|DPI-|SQLSTATE|ENOENT|EACCES|[A-Za-z]:\\\\|\/(?:etc|home|var|tmp)\/)/i.test(
      JSON.stringify(response.json)), 'configuration or storage diagnostics exposed');
    return;
  }
  ctx.check(response.status,'summary status',200);
  const j = response.json;
  ctx.check(j?.code===200 && typeof j.message==='string' && j.message.length>0 && j.meta===null &&
    Object.keys(j).sort().join(',')==='code,data,message,meta','success envelope',true);
  ctx.check(String(response.headers['cache-control']).toLowerCase().split(',').map(x=>x.trim()).sort(),
    'cache policy',['no-store','private']);
  const d = j.data;
  ctx.check(Object.keys(d??{}).sort().join(',')===[...COUNTS,'updated_at'].sort().join(',') &&
    COUNTS.every(k=>Number.isSafeInteger(d[k]) && d[k]>=0) &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(d.updated_at) &&
    Number.isFinite(Date.parse(d.updated_at)), 'complete snapshot',true);
  steps.push({requestId:response.id,actor,phase:grant.phase,counts:COUNTS.map(k=>d[k]),updated_at:d.updated_at});
  ctx.check(d.moderation_pending,'moderation_pending',count);
}

async function verify(req) {
  need(req.group==='policy' && stacks.includes(req.target) && req.case?.id===CASE,'unowned batch row');
  need(process.env.B12_BACKEND_CONFIG && isAbsolute(process.env.B12_BACKEND_CONFIG),'missing isolated profile');
  const cfg = await jsonFile(process.env.B12_BACKEND_CONFIG);
  const ctx = new Observer(req,cfg,steps);
  const f = ctx.fixture;
  need(f.exclusivePolicyLease===true,'prearranged isolated policy lease required');
  const aliases = [f.site, f.replica, f.peer];
  need(aliases.every(alias) && new Set(aliases).size===3,'two direct instances and one other stack required');
  const nodes = aliases.map(k => ctx.endpoint(k));
  need(nodes.every(n=>pin(n.head)&&pin(n.tree)&&alias(n.instance)) &&
    new Set(nodes.map(n=>n.instance)).size===3 && new Set(nodes.map(n=>n.url.origin)).size===3 &&
    nodes[0].backend===req.target && nodes[1].backend===req.target && nodes[2].backend!==req.target,
    'distinct pinned instances and cross-stack peer required');
  const ctrl = process.env.B12_POLICY_CONTROL_DIR, audit = process.env.B12_BACKEND_AUDIT_DIR;
  need(ctrl && audit && isAbsolute(ctrl) && isAbsolute(audit),'private rotation or observation service missing');
  const actors = ['a','keeper','b'];
  need(new Set(actors.map(k=>ctx.actor(k).userId)).size===3,'distinct isolated actor sessions required');
  for (const site of nodes) {
    for (const who of actors) await ctx.owner(who,site);
  }
  const boots=new Map();
  let previous=0, fixtureVersion, ceiling;
  for (const [phase, expected] of phases) {
    const grant=await rotate(ctx,ctrl,nodes,phase,previous,fixtureVersion,ceiling);
    previous=grant.version; fixtureVersion=grant.fixtureVersion; ceiling=grant.ceilingDigest;
    const checks=await Promise.allSettled(nodes.flatMap(site => Object.entries(expected).map(
      ([who,count]) => readOwner(ctx,site,who,count,grant,audit,boots))));
    const errors=checks.filter(c=>c.status==='rejected').map(c=>c.reason);
    if (errors.length) throw errors.find(e=>e instanceof Failed) ?? errors[0];
  }
}
let req={}, id='policy.unknown', dir, state='BLOCKED', reason='invalid batch input';
try {
  const chunks=[]; let size=0;
  for await(const chunk of process.stdin) {
    size+=chunk.length; need(size<=262144,'batch input too large'); chunks.push(chunk);
  }
  req=JSON.parse(Buffer.concat(chunks).toString());
  need(typeof req.run==='string' && req.run.length>0 && typeof req.checkouts==='string' &&
    isAbsolute(req.checkouts) && basename(req.checkouts)==='trees' &&
    basename(dirname(req.checkouts))===req.run,'batch output not bound');
  need(stacks.includes(req.target) && req.group==='policy' && req.case?.id===CASE,'unowned row');
  id='policy.'+req.target+'.'+CASE;
  dir=join(dirname(req.checkouts),'policy-evidence');
  await verify(req); state='PASS'; reason='all six rotation phases witnessed';
} catch(e) {
  state=e instanceof Blocked || e instanceof SyntaxError?'BLOCKED':'FAIL';
  reason=e instanceof Blocked || e instanceof Failed?e.message:'unusable batch input or adapter error';
}
let evidence;
const observed={reason,phases:steps.filter(s=>s.committedAt).length,
  requests:steps.filter(s=>s.request && s.method==='GET').length};
async function save(root) {
  const path=join(root,id+'-'+randomUUID()+'.json');
  await writeFile(path, JSON.stringify({id,run:req.run,status:state,head:req.heads?.[req.target],
    tree:req.trees?.[req.target],observed,steps},null,2)+'\n',{mode:0o600,flag:'wx'});
  return path;
}
try {
  await mkdir(dir,{recursive:true,mode:0o700}); evidence=await save(dir);
} catch {
  if (state==='PASS') {state='BLOCKED'; observed.reason='batch evidence directory unavailable';}
  evidence=await save(await mkdtemp(join(tmpdir(),'b12-policy-')));
}
process.stdout.write(JSON.stringify({id,run:req.run,status:state,observed,evidence})+'\n');
process.exitCode={PASS:0,FAIL:1,BLOCKED:2}[state];
