#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, lstatSync, openSync, writeFileSync, closeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { Observer, Blocked, need, positive } from './backend-io.mjs';
import { BOOKMARK, HISTORY, bookmarks, revisions } from './interop-cases.mjs';

const AUTHORITY = '037a5dc68c1a182f7186317b6c7d6aa91ca18c32';
const STACKS = new Set(['nuxt','go','rust']);
const CASES = new Map([[BOOKMARK,bookmarks],[HISTORY,revisions]]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const plain = x => x && typeof x === 'object' && !Array.isArray(x);
const read = name => JSON.parse(readFileSync(name,'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const now = () => new Date().toISOString();

function checkRequest(req,site) {
  need(req?.protocol==='b21-observation/1' && req.group==='interop' && req.authority===AUTHORITY &&
    UUID.test(req.run) && UUID.test(req.trial) && DIGEST.test(req.vectorSha256) && CASES.has(req.case) &&
    Number.isFinite(Date.parse(req.openedAt)), 'unsupported interop request');
  const roles = req.target.split('->');
  need(roles.length===2 && roles.every(x=>STACKS.has(x)), 'invalid ordered pair');
  const involved = [...new Set(roles)].sort();
  need(site?.isolated===true && TOKEN.test(req.siteBinding) && req.siteBinding===site.binding &&
    same(Object.keys(req.heads ?? {}).sort(),involved) &&
    same(Object.keys(req.deploymentReceipts ?? {}).sort(),involved), 'isolated site or deployment bindings unavailable');
  need(Array.isArray(req.measurements) && req.measurements.length > 0 &&
    req.measurements.every(m=>['http','oracle','dml','control'].includes(m.source) && TOKEN.test(m.key) &&
      TOKEN.test(req.sourceBindings?.[m.source]) && req.sourceBindings[m.source]===site.sourceBindings?.[m.source]),
    'measurement or independent source binding missing');
  const sources=[...new Set(req.measurements.map(m=>m.source))].sort();
  need(same(Object.keys(req.sourceBindings).sort(),sources) &&
    new Set(Object.values(req.sourceBindings)).size===sources.length,
    'independent sources must have distinct bindings');
  return roles;
}

class Trial {
  constructor(req,site) {
    const [writer,reader] = checkRequest(req,site);
    this.req=req;
    const cfg=site.interop;
    need(plain(cfg) && plain(cfg.fixtures) && plain(cfg.controller), 'private interop fixture configuration missing');
    const fixture=cfg.fixtures?.[req.case]?.[req.target];
    need(plain(fixture) && TOKEN.test(fixture.lease) && fixture.disposable===true, 'dedicated disposable pair lease missing');
    this.fixture=fixture;
    this.auditDir=cfg.auditDir;
    need(typeof this.auditDir==='string' && isAbsolute(this.auditDir) && lstatSync(this.auditDir).isDirectory(),
      'independent interop audit directory missing');
    this.receiptDir=cfg.receiptDir;
    need(typeof this.receiptDir==='string' && isAbsolute(this.receiptDir) &&
      this.receiptDir!==this.auditDir && lstatSync(this.receiptDir).isDirectory(),
      'private collector receipt directory missing');
    this.exe=cfg.controller.executable;
    this.exeDigest=cfg.controller.sha256;
    need(typeof this.exe==='string' && isAbsolute(this.exe) && lstatSync(this.exe).isFile() &&
      DIGEST.test(this.exeDigest) && hash(readFileSync(this.exe))===this.exeDigest,
      'fixed fixture controller unavailable');
    const sites={}, trees={};
    for (const stack of [writer,reader]) {
      const p=site.deployments?.[stack], origin=cfg.origins?.[stack];
      need(plain(p) && SHA.test(req.heads[stack]) && p.head===req.heads[stack] &&
        SHA.test(p.tree) && TOKEN.test(p.receipt) && p.receipt===req.deploymentReceipts[stack] &&
        typeof origin==='string', 'candidate origin or deployment receipt unavailable');
      trees[stack]=p.tree;
      sites[stack]={backend:stack,head:p.head,tree:p.tree,origin};
    }
    const roles = req.case===HISTORY ? ['owner','reviewer'] : ['owner'];
    const actors = Object.fromEntries(roles.map(role=>{
      const actor=fixture.actors?.[role];
      need(plain(actor) && positive(actor.userId) && /^B12_[A-Z0-9_]+$/.test(actor.tokenEnv ?? ''),
        'missing isolated identity');
      return [role,actor];
    }));
    need(roles.length===1 || actors.owner.userId!==actors.reviewer.userId, 'author and reviewer must differ');
    this.logs=[];
    const observerRequest={...req,trees,case:{id:req.case}};
    this.io=new Observer(observerRequest,{run:req.run,isolated:true,sites,
      cases:{[req.target]:{[req.case]:{site:writer,actors}}}},this.logs);
    this.sites={writer:this.io.site,reader:this.io.endpoint(reader)};
    for (const role of roles) this.io.actor(role);
    this.httpStart=now();
    this.httpValues={};
    this.trees=trees;
  }

  claim() {
    // Different nonce/trial values cannot replay the same row or reuse its mutable seed
    // within one batch. Retain claims on failures and reconcile at the fixture source.
    const key = hash(JSON.stringify([this.req.run,this.fixture.lease]));
    const fd=openSync(join(this.receiptDir,key+'.claimed'),'wx',0o600);
    try { writeFileSync(fd,JSON.stringify({trial:this.req.trial,case:this.req.case,target:this.req.target})); }
    finally { closeSync(fd); }
  }

  http(side,step,method,path,actor,body,ref=randomUUID()) {
    return this.io.http(method,path,actor,body,this.sites[side],{id:ref,step:'b21-'+step});
  }

  async identities() {
    for (const side of ['writer','reader']) {
      const r=await this.http(side,side+'-owner','GET','/api/v2/users/me','owner');
      need(r.status===200 && r.json?.code===200 && r.json?.data?.user_id===this.io.actor('owner').userId,
        'both fixed services must authenticate the same owner');
    }
    if (this.req.case===HISTORY) {
      const r=await this.http('reader','reader-reviewer','GET','/api/v2/users/me','reviewer');
      need(r.status===200 && r.json?.code===200 && r.json?.data?.user_id===this.io.actor('reviewer').userId,
        'reader moderator session does not match');
    }
  }

  refs() {
    return this.logs.map(x=>({request:x.request,site:x.site,step:x.step,actor:x.actor,
      start:x.start,end:x.end,status:x.status}));
  }

  async phase(phase,params={}) {
    const binding={request:this.req,phase,action:randomUUID(),lease:this.fixture.lease,
      trees:this.trees,requests:this.refs()};
    need(hash(readFileSync(this.exe))===this.exeDigest,'fixture controller changed');
    const child=spawn(this.exe,[],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    await tell(child,binding,params);
    if (phase==='bind-isolated-pair' || phase==='history-remove-assignment') {
      const result=read(join(this.auditDir,binding.action+'.gate.json'));
      need(same(result.context,binding), 'gate witness from a different trial');
      if (phase==='bind-isolated-pair') {
        need(result.sameOracle===true && result.exclusiveLease===true &&
          same(result.deploymentReceipts,this.req.deploymentReceipts), 'missing same-Oracle and deployment witness');
      } else {
        need(result.assignmentRemoved===true && result.targetPostUnchanged===true &&
          result.sameReviewerSession===true && result.globalAuthorityUnchanged===true,
          'target-specific revocation witness unavailable');
      }
    }
    return binding;
  }

  saveHttp(evidence) {
    const fd=openSync(join(this.receiptDir,this.req.trial+'.http.json'),'wx',0o600);
    try { writeFileSync(fd,JSON.stringify({binding:this.req,requests:this.refs(),evidence})); }
    finally { closeSync(fd); }
  }

  async proof() {
    const binding=await this.phase('seal');
    const out={};
    for (const source of Object.keys(this.req.sourceBindings).filter(x=>x!=='http')) {
      const path=join(this.auditDir,this.req.trial+'.'+source+'.json');
      let file;
      try { if (lstatSync(path).isFile()) file=read(path); } catch { continue; }
      if (!plain(file) || !same(file.context,binding) || !plain(file.evidence)) continue;
      const e=file.evidence, start=Date.parse(e.startedAt), end=Date.parse(e.finishedAt);
      if (e.binding!==this.req.sourceBindings[source] || e.trial!==this.req.trial || e.complete!==true ||
          !TOKEN.test(e.receipt) || !plain(e.values) || !Number.isFinite(start) || !Number.isFinite(end) ||
          start<Date.parse(this.req.openedAt) || end> Date.now() || end<start) continue;
      const values={};
      for (const {key} of this.req.measurements.filter(m=>m.source===source)) {
        if (Object.hasOwn(e.values,key)) values[key]=safeValue(e.values[key]);
      }
      out[source]={binding:e.binding,trial:e.trial,complete:true,receipt:e.receipt,
        startedAt:e.startedAt,finishedAt:e.finishedAt,values};
    }
    return out;
  }
}

function safeValue(value) {
  // Defined independent measurements contain only booleans, counts, and the
  // two known operation names. Do not copy opaque Oracle or response data.
  if (Array.isArray(value) && value.length<=8) return value.map(safeValue);
  if (typeof value==='boolean' || Number.isSafeInteger(value) ||
      ['attach','unbookmark'].includes(value)) return value;
  return null;
}

function tell(child,binding,params) {
  return new Promise((resolve,reject)=>{
    let stdout='', bytes=0;
    const timer=setTimeout(()=>{ child.kill(); reject(new Blocked('fixture controller timed out')); },20000);
    child.stdout.on('data',data=>{
      bytes+=data.length;
      if (bytes>128*1024) { child.kill(); return; }
      stdout+=data.toString('utf8');
    });
    child.on('error',()=>{ clearTimeout(timer); reject(new Blocked('fixture controller unavailable')); });
    child.stdin.on('error',()=>reject(new Blocked('fixture controller stdin unavailable')));
    child.on('close',code=>{
      clearTimeout(timer);
      try {
        const reply=JSON.parse(stdout);
        need(code===0 && reply.available===true && same(reply.binding,binding),
          'missing or mismatched fixture stage: '+binding.phase);
        resolve();
      } catch {
        reject(new Blocked('missing or mismatched fixture stage: '+binding.phase));
      }
    });
    child.stdin.end(JSON.stringify({binding,params}));
  });
}

function httpEvidence(t) {
  const values={};
  for (const {key} of t.req.measurements.filter(m=>m.source==='http')) {
    if (Object.hasOwn(t.httpValues,key)) values[key]=safeValue(t.httpValues[key]);
  }
  if (!Object.keys(values).length) return {};
  return {http:{binding:t.req.sourceBindings.http,trial:t.req.trial,complete:true,
    receipt:'http-'+t.req.trial,startedAt:t.httpStart,finishedAt:now(),values}};
}

async function main() {
  const req=JSON.parse(readFileSync(0,'utf8'));
  let reply={binding:req,status:'blocked'};
  try {
    const site=read(process.env.B21_SITE_FILE);
    const t=new Trial(req,site);
    t.claim();
    await t.phase('bind-isolated-pair');
    await t.identities();
    let independent={};
    try {
      await CASES.get(req.case)(t);
      independent=await t.proof();
    } catch { /* Preserve measured HTTP only; missing fields stay absent. */ }
    const http=httpEvidence(t);
    t.saveHttp(http);
    const evidence={...http,...independent};
    if (Object.keys(evidence).length) reply={binding:req,status:'observed',evidence};
  } catch { /* Private configuration, transport, or fixture unavailable. */ }
  return reply;
}

console.log(JSON.stringify(await main()));
