#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, lstatSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual as same } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { Observer, Blocked, need, positive } from './backend-io.mjs';
import { CASES, MIXED } from './search-cases.mjs';
import { WITNESS_STEPS } from './witness-steps.mjs';

const invoke = promisify(execFile);
const AUTHORITY = '3df83021ef446d8ed6ca786ef0fa5c239cc4d3b2';
const SHA = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STACKS = new Set(['nuxt','go','rust']);
const SOURCES = new Set(['http','oracle-fixture','grant-history','clock','oracle-scn','oracle-audit','rate-control']);
const read = file => JSON.parse(readFileSync(file,'utf8'));
const hash = data => createHash('sha256').update(data).digest('hex');
const now = () => new Date().toISOString();
const token = value => typeof value === 'string' && TOKEN.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const localDir = path => typeof path === 'string' && isAbsolute(path) && lstatSync(path).isDirectory();
const iso = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));

function validate(req, site, manifest) {
  need(req?.protocol==='b22-observation/1' && req.group==='search' && req.authority===AUTHORITY &&
    manifest?.authority?.head===AUTHORITY && UUID.test(req.run) && UUID.test(req.trial) &&
    SHA256.test(req.vectorSha256) && iso(req.openedAt) && CASES.has(req.case), 'unsupported search request');
  const sides = req.target.split('->');
  need(sides.length<=2 && sides.every(name=>STACKS.has(name)) &&
    (sides.length===1 || req.case===MIXED), 'unsupported search target');
  const involved = [...new Set(sides)].sort();
  need(site?.isolated===true && token(req.siteBinding) && req.siteBinding===site.binding &&
    same(Object.keys(req.heads ?? {}).sort(),involved) &&
    same(Object.keys(req.deploymentReceipts ?? {}).sort(),involved), 'site or deployment bindings invalid');
  need(Array.isArray(req.measurements) && req.measurements.length>0 &&
    req.measurements.every(m=>SOURCES.has(m.source) && token(m.key) &&
      token(req.sourceBindings?.[m.source]) && req.sourceBindings[m.source]===site.sourceBindings?.[m.source]),
    'measurement or source binding unavailable');
  const sources=[...new Set(req.measurements.map(m=>m.source))].sort();
  need(same(Object.keys(req.sourceBindings).sort(),sources) &&
    new Set(Object.values(req.sourceBindings)).size===sources.length,'non-independent trial sources');
  return [sides[0],sides.at(-1)];
}

class SearchTrial {
  constructor(req, site, manifest) {
    [this.producer,this.consumer]=validate(req,site,manifest);
    this.req=req;
    const cfg=site.search;
    this.fixture=cfg?.fixtures?.[req.case]?.[req.target];
    need(plain(this.fixture) && token(this.fixture.lease) && this.fixture.disposable===true &&
      localDir(cfg.receiptDir), 'isolated search lease and private receipt directory required');
    this.cfg=cfg;
    this.logs=[];
    this.notes={};
    this.values={};
    this.projected=new Map();
    this.verifiedActors=new Set();
    const sites={}, trees={};
    for (const stack of new Set([this.producer,this.consumer])) {
      const pin=manifest.candidates?.[stack], dep=site.deployments?.[stack];
      need(plain(pin) && plain(dep) && SHA.test(pin.head) && SHA.test(pin.tree) &&
        dep.head===pin.head && dep.tree===pin.tree && req.heads[stack]===pin.head &&
        dep.receipt===req.deploymentReceipts[stack] && token(dep.receipt) &&
        typeof dep.origin==='string','fixed deployment does not match the scheduled candidate');
      sites[stack]={backend:stack,head:pin.head,tree:pin.tree,origin:dep.origin};
      trees[stack]=pin.tree;
    }
    this.trees=trees;
    this.io=new Observer({...req,trees,case:{id:req.case}},{run:req.run,isolated:true,sites,
      cases:{[req.target]:{[req.case]:{site:this.producer,actors:this.fixture.actors}}}},this.logs);
    this.sites={producer:this.io.site,consumer:this.io.endpoint(this.consumer)};
    this.io.actor('owner');
  }

  claim() {
    // Exclusive for the whole case/lease, including prepared admin steps.
    const key=hash(JSON.stringify([this.req.run,this.fixture.lease]));
    writeFileSync(join(this.cfg.receiptDir,key+'.claimed'),JSON.stringify({
      trial:this.req.trial,case:this.req.case,target:this.req.target
    }),{flag:'wx',mode:0o600});
  }

  note(step,result) {
    this.notes[step]=result === undefined ? 'BLOCKED' : result ? 'observed-match' : 'observed-mismatch';
  }

  refs() {
    return this.logs.map(({request,site,step,actor,start,end,status,businessCode})=>
      ({request,site,step,actor,start,end,status,businessCode}));
  }

  async phase(phase, details) {
    const config=this.cfg.controller, exe=config?.executable;
    need(typeof exe==='string' && isAbsolute(exe) && lstatSync(exe).isFile() &&
      SHA256.test(config.sha256) && hash(readFileSync(exe))===config.sha256,
      'fixed search controller missing');
    const binding=JSON.parse(JSON.stringify({request:this.req,lease:this.fixture.lease,trees:this.trees,
      phase,action:randomUUID(),details,requests:this.refs()}));
    const args={timeout:12000,maxBuffer:128*1024,windowsHide:true};
    const operation=invoke(exe,[],args);
    operation.child.stdin.on('error',()=>{});
    operation.child.stdin.end(JSON.stringify({binding}));
    const {stdout}=await operation;
    const reply=JSON.parse(stdout);
    need(reply.available===true && same(reply.binding,binding),'controlled trial step unavailable');
    return binding;
  }

  async identity(side, actor) {
    const site=this.sites[side], selector=site.alias+'/'+actor;
    if (actor===null || actor==='revoked' || this.verifiedActors.has(selector)) return;
    const identity=this.io.actor(actor);
    const reply=await this.io.http('GET','/api/v2/users/me',actor,undefined,site,{step:'b22-identity'});
    need(reply.status===200 && reply.json?.code===200 && reply.json?.data?.user_id===identity.userId,
      'isolated owner or peer identity not confirmed');
    this.verifiedActors.add(selector);
  }

  async get(side,step,path,{actor='owner',arm=false}={}) {
    const site=this.sites[side], request=randomUUID();
    try {
      await this.identity(side,actor);
      if (arm) await this.phase('arm',{step,request,stack:site.backend,actor});
      const r=await this.io.http('GET',path,actor,undefined,site,{id:request,step:'b22-'+step});
      this.notes[step]='observed';
      return {...r,run:this.req.run,trial:this.req.trial,stack:site.backend,head:site.head,actor,request,
        deploymentReceipt:this.req.deploymentReceipts[site.backend]};
    } catch {
      this.notes[step]='BLOCKED';
      return undefined;
    }
  }

  async evidence() {
    if (!this.cfg.auditDir || !localDir(this.cfg.auditDir)) return {};
    const seal=await this.phase('seal',{probeStates:this.notes});
    const all = this.refs().filter(row=>row.step!=='b22-identity' && Number.isInteger(row.status));
    const known=new Map(all.map(row=>[row.request,row.step]));
    const zeroReads=all.filter(row=>['b22-zero-first','b22-zero-next'].includes(row.step)).map(row=>row.request);
    const rateRead=all.find(row=>row.step==='b22-read-tier-exhausted')?.request;
    const observed={};
    for (const source of Object.keys(this.req.sourceBindings).filter(x=>x!=='http')) {
      const file=join(this.cfg.auditDir,this.req.trial+'.'+source+'.json');
      let report;
      try {
        if (!lstatSync(file).isFile() || lstatSync(file).size>256*1024) continue;
        report=read(file);
      } catch { continue; }
      const e=report?.evidence;
      if (!same(report?.context,seal) || !plain(e) || e.binding!==this.req.sourceBindings[source] ||
          e.trial!==this.req.trial || e.complete!==true || !token(e.receipt) ||
          !iso(e.startedAt) || !iso(e.finishedAt) || Date.parse(e.startedAt)<Date.parse(this.req.openedAt) ||
          Date.parse(e.finishedAt)>Date.now() || Date.parse(e.finishedAt)<Date.parse(e.startedAt) ||
          !plain(e.values) || !plain(report.measurementRequests)) continue;
      const values={};
      for (const {key} of this.req.measurements.filter(x=>x.source===source)) {
        const refs=report.measurementRequests[key];
        if (!Array.isArray(refs) || !refs.length || new Set(refs).size!==refs.length ||
            !refs.every(id=>known.has(id))) continue;
        const steps=new Set(refs.map(id=>known.get(id)));
        if (!Object.hasOwn(WITNESS_STEPS,key) || !WITNESS_STEPS[key].every(step=>steps.has('b22-'+step))) continue;
        if (source==='rate-control' && !same(refs,[rateRead])) continue;
        if (['oracle-scn','oracle-audit'].includes(source) &&
            (zeroReads.length!==2 || !same([...refs].sort(),[...zeroReads].sort()))) continue;
        if (typeof e.values[key]==='boolean' || Number.isSafeInteger(e.values[key])) values[key]=e.values[key];
      }
      if (Object.keys(values).length) observed[source]={binding:e.binding,trial:e.trial,complete:true,
        receipt:e.receipt,startedAt:e.startedAt,finishedAt:e.finishedAt,values};
    }
    return observed;
  }

  finish(start, observed) {
    const values=Object.fromEntries(this.req.measurements.filter(m=>m.source==='http' &&
      Object.hasOwn(this.values,m.key)).map(({key})=>[key,this.values[key]]));
    const receipt='search-http-'+this.req.trial;
    writeFileSync(join(this.cfg.receiptDir,receipt+'.json'),JSON.stringify({binding:this.req,
      requests:this.refs(),subitems:this.notes,measurements:values}),{mode:0o600,flag:'wx'});
    if (Object.keys(values).length) observed.http={binding:this.req.sourceBindings.http,
      trial:this.req.trial,complete:true,receipt,startedAt:start,finishedAt:now(),values};
    return observed;
  }
}

async function main() {
  const req=JSON.parse(readFileSync(0,'utf8'));
  try {
    const trial=new SearchTrial(req,read(process.env.B22_SITE_FILE),read(process.env.B22_CANDIDATES_FILE));
    trial.claim();
    const start=now();
    try {
      if (trial.cfg.controller) {
        try { await trial.phase('begin',{}); }
        catch { trial.notes.controller='BLOCKED'; }
      }
      await CASES.get(req.case)(trial);
    } catch (error) {
      trial.notes.adapter = error instanceof Blocked ? 'BLOCKED' : 'observation interrupted';
    }
    let external={};
    try { external=await trial.evidence(); } catch { trial.notes.independent='BLOCKED'; }
    const evidence=trial.finish(start,external);
    if (Object.keys(evidence).length) return {binding:req,status:'observed',evidence};
  } catch { /* Trial setup and private failures do not enter the public receipt. */ }
  return {binding:req,status:'blocked'};
}

console.log(JSON.stringify(await main()));
