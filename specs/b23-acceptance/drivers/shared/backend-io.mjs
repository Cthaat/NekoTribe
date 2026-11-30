import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';

export const SUMMARY = '/api/v2/sync/unread-summary';
export const COUNTS = ['notifications_unread','dm_unread','channel_unread','mentions_unread','group_invites_pending','moderation_pending'];
export class Blocked extends Error {}
export class Failed extends Error {}
export function need(ok, label) { if (!ok) throw new Blocked(label); }
export const positive = n => Number.isSafeInteger(n) && n > 0;

export class Observer {
  constructor(req, cfg, evidence) {
    this.req = req;
    this.log = evidence;
    need(cfg.run === req.run && cfg.isolated === true, 'private isolated configuration for this run required');
    this.cfg = cfg;
    this.fixture = cfg.cases?.[req.target]?.[req.case.id];
    need(this.fixture, 'missing dedicated seeded fixture for target/case');
    this.site = this.endpoint(this.fixture.site);
    this.identities = new Set();
  }
  check(actual, label, expected) {
    const scrub = x => Array.isArray(x) ? x.map(scrub) :
      typeof x === 'string' && ![expected].flat().includes(x) ? '[unexpected string]' : x;
    this.log.push({assertion: label, actual:scrub(actual), expected});
    if (!isDeepStrictEqual(actual, expected)) throw new Failed(label);
  }
  field(name) {
    const value = this.fixture[name];
    need(positive(value), 'missing positive fixture ID: '+name);
    return value;
  }
  endpoint(alias,formal=false) {
    const site = this.cfg.sites?.[alias];
    need(site && ['nuxt','go','rust'].includes(site.backend), 'missing configured backend endpoint');
    let head=this.req.heads[site.backend],tree=this.req.trees[site.backend];
    if(formal) {
      tree=this.req.trees['formal-'+site.backend];
      try { head=execFileSync('git',['-C',join(this.req.checkouts,'..','formal',site.backend),'rev-parse','HEAD'],
        {encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:2000}).trim(); }
      catch { throw new Blocked('formal checkout identity unavailable'); }
    }
    need(site.head === head && site.tree === tree &&
      /^[0-9a-f]{40}$/.test(site.head) && /^[0-9a-f]{40}$/.test(site.tree), 'service deployment pins differ from batch pins');
    const u = new URL(site.origin);
    need(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password &&
      u.pathname === '/' && !u.search && !u.hash, 'invalid isolated service origin');
    return {...site, url:u, alias};
  }
  actor(name) {
    const a = this.fixture.actors?.[name];
    need(a && positive(a.userId) && /^B12_[A-Z0-9_]+$/.test(a.tokenEnv), 'missing disposable session: '+name);
    const token = process.env[a.tokenEnv];
    need(token && !/[\r\n]/.test(token), 'missing session credential: '+name);
    return {...a, token};
  }
  async owner(name, site=this.site) {
    const key = site.alias+'/'+name;
    if (!this.identities.has(key)) {
      const a = this.actor(name);
      const r = await this.http('GET','/api/v2/users/me',name,undefined,site);
      need(r.status===200 && r.json?.data?.user_id===a.userId, 'fixture owner/session preflight did not match');
      this.identities.add(key);
    }
  }
  async http(method, path, actor='a', payload, site=this.site, request={}) {
    const reqId = request.id ?? randomUUID();
    const phase = this.log.length;
    const start = Date.now();
    const headers = {Accept:'application/json', 'X-Request-ID':reqId, 'X-B12-Run':encodeURIComponent(this.req.run),
      'X-B12-Case':this.req.case.id, 'X-B12-Target':this.req.target};
    if (request.step) headers['X-B12-Step'] = request.step;
    if (request.trial) headers['X-B23-Trial'] = request.trial;
    if (actor !== null) headers.Authorization = 'Bearer '+(actor==='invalid' ? 'invalid-b12-fixture' : this.actor(actor).token);
    const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
    if (body) Object.assign(headers, {'Content-Type':'application/json','Content-Length':body.length});
    const io = site.url.protocol === 'https:' ? https : http;
    // Direct socket to the configured origin. Neither redirects nor proxy environment are followed.
    const tag = path.split('?')[0].replace(/\b[0-9]+\b/g, ':id').replace(/\/sessions\/[^/]+$/,'/sessions/:session');
    const entry = {request:reqId, site:site.alias, step:request.step, actor, method, path:tag, start};
    this.log.push(entry);
    const r = await new Promise((resolve,reject)=>{
      const request = io.request(site.url, {method,path,headers,agent:false}, res=>{
        const headersAt=Date.now();
        const chunks=[]; let bytes=0;
        res.on('data', chunk=>{
          bytes+=chunk.length;
          if(bytes>1024*1024) { request.destroy(); reject(new Failed('oversized response')); }
          else chunks.push(chunk);
        });
        res.on('error',()=>reject(new Blocked('incomplete response; inspect isolated service')));
        res.on('end',()=>{const raw=Buffer.concat(chunks); let json=null; try { json=JSON.parse(raw.toString('utf8')); } catch {}
          resolve({status:res.statusCode,headers:res.headers,json,id:reqId,phase,site,step:request.step,actor,...(request.captureRaw===true ? {body:raw,headersAt,rawHeaders:res.rawHeaders,endedAt:Date.now()} : {})});});
      });
      const timer=setTimeout(()=>request.destroy(new Error('deadline')),7000);
      request.on('close',()=>clearTimeout(timer));
      request.on('error',()=>reject(new Blocked('service transport unavailable; verify fixture before retrying a write')));
      request.end(body);
    });
    Object.assign(entry,{end:Date.now(),status:r.status});
    const businessCode=r.json?.error ? r.json?.data?.code : r.json?.code;
    if (Number.isSafeInteger(businessCode)) entry.businessCode=businessCode;
    entry.metaNull=(r.json?.error ? r.json?.data?.meta : r.json?.meta)===null;
    return r;
  }
  async write(method,path,actor,payload) {
    need(this.fixture.disposableWrites===true, 'isolated disposable writes not configured');
    await this.owner(actor);
    const r=await this.http(method,path,actor,payload);
    this.check(r.status,'business HTTP status',200);
    this.check(r.json?.code,'business response code',200);
    return r.json.data;
  }
  async sample(actor='a',site=this.site,request={}) {
    const r=await this.http('GET',SUMMARY,actor,undefined,site,request);
    this.check(r.status,'summary HTTP status',200);
    const j=r.json;
    this.check(j?.code===200 && typeof j.message==='string' && j.message.length>0 && j.meta===null &&
      isDeepStrictEqual(Object.keys(j).sort(),['code','data','message','meta']), 'success envelope', true);
    this.check(String(r.headers['cache-control']).split(',').map(s=>s.trim().toLowerCase()).sort(), 'cache control',['no-store','private']);
    const d=j.data;
    this.check(Object.keys(d??{}).sort(), 'summary fields',[...COUNTS,'updated_at'].sort());
    this.check(COUNTS.every(k=>Number.isSafeInteger(d[k])&&d[k]>=0) &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(d.updated_at) &&
      Number.isFinite(Date.parse(d.updated_at)), 'counts and UTC milliseconds',true);
    this.log.push({sample:r.id,counts:COUNTS.map(k=>d[k]),updated_at:d.updated_at});
    return {counts:COUNTS.map(k=>d[k]), stamp:d.updated_at,id:r.id,site,step:r.step,actor};
  }
  error(r,status) {
    this.check(r.status,'HTTP error status',status);
    const j=r.json;
    this.check(j?.statusCode===status && j.error===true && ['url','message','statusMessage'].every(k=>typeof j[k]==='string'&&j[k].length>0) &&
      j.data?.code===100*status+1 && typeof j.data.message==='string' && j.data.message.length>0 &&
      j.data.data===null && j.data.meta===null,'v2 error envelope',true);
    if(status===503) this.check(!/ORA-\d+|DPI-\d+|SQLSTATE|SELECT\s.+FROM|stack trace/i.test(JSON.stringify(j)), 'no known database diagnostics',true);
  }
  // A trusted isolated server observer emits a separate request-correlated file.
  // Missing facts cannot turn successful HTTP assertions into proof about database writes.
  async witness(r, expected, stage, bounds={}) {
    const dir = process.env.B12_BACKEND_AUDIT_DIR;
    need(dir,'request-correlated server observer missing');
    let record;
    for(let attempt=0; attempt<15; attempt++) {
      try { record=JSON.parse(await readFile(join(dir,r.id+(stage?'.'+stage:'')+'.json'),'utf8')); break; }
      catch { await pause(100); }
    }
    need(record?.request===r.id && record.run===this.req.run && record.case===this.req.case.id &&
      record.head===(r.site??this.site).head && record.tree===(r.site??this.site).tree,
      'missing or mismatched server observation');
    if(r.step) need(record.site===r.site.alias && record.step===r.step && record.target===this.req.target &&
      record.owner===this.actor(r.actor).userId && record.domain===this.fixture.domain &&
      (!stage || record.stage===stage), 'specialized observer correlation mismatch');
    for (const [k,v] of Object.entries(expected)) {
      need(Object.hasOwn(record.facts??{},k),'observer missing fact: '+k);
      const actual=record.facts[k];
      // Only record booleans and numbers; unknown observer text stays private.
      this.check(typeof actual==='boolean'||Number.isFinite(actual)?actual:null, 'observer.'+k,v);
    }
    for (const [k,[min,max]] of Object.entries(bounds)) {
      const n=record.facts?.[k];
      need(Number.isSafeInteger(n),'missing integer timing observation: '+k);
      this.log.push({observer:r.id,metric:k,value:n,min,max});
      this.check(n>=min && n<=max,'observer range '+k,true);
    }
    this.log.push({observer:r.id,stage,...Number.isSafeInteger(record.facts?.sessionTouches) && {sessionTouches:record.facts.sessionTouches}});
  }
}
