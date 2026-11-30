import { spawn } from 'node:child_process';
import { randomUUID,createHash } from 'node:crypto';
import { readFile,writeFile,appendFile,mkdir,stat } from 'node:fs/promises';
import { isAbsolute,join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { Observer,Blocked,need,positive } from '../shared/backend-io.mjs';
import { openStream } from './sse.mjs';
import { canRetryDigest } from './recipes.mjs';

const protocol='b23-reading-private/1';
const token=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const fileKey=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const pin=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const sha=value=>createHash('sha256').update(value).digest('hex');
function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(', ')+']';
  if (value && typeof value==='object') return '{'+Object.keys(value).sort().map(key=>
    JSON.stringify(key)+': '+canonical(value[key])).join(', ')+'}';
  return JSON.stringify(value);
}
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const id=value=>positive(value)&&value<=999999999999999;
export const stamp=value=>new Date(value??Date.now()).toISOString();

async function json(path) {
  const info=await stat(path);
  need(info.isFile()&&info.size<=1024*1024,'bounded private JSON required');
  return JSON.parse(await readFile(path,'utf8'));
}
function write(path,value) {
  return writeFile(path,JSON.stringify(value),{mode:0o600,flag:'wx'});
}
function sourcePath(root,trial,source) {
  return join(root,trial,source+'.json');
}
const routes={
  post:'/api/v2/ai/posts/{id}/summarize',
  digest:'/api/v2/ai/chat/channels/{id}/digest',
  legacy:'/api/v2/chat/channels/{id}/messages'
};

function exchange(path,input) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path],{stdio:['pipe','pipe','ignore'],windowsHide:true,timeout:10000});
    const chunks=[];
    let size=0, overflow=false;
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if (size>65536) {overflow=true;child.kill();}
      else chunks.push(chunk);
    });
    child.stdin.on('error',()=>{});
    child.on('error',()=>reject(new Blocked('private controller unavailable')));
    child.on('close',code=>{
      if (code!==0 || overflow) {reject(new Blocked('private controller unavailable'));return;}
      try {resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
      catch {reject(new Blocked('invalid private controller reply'));}
    });
    child.stdin.end(JSON.stringify(input),'utf8');
  });
}

function fixtureExpected(step) {
  if (step.refs!==undefined) {
    need(Array.isArray(step.refs)&&step.refs.length<=50&&step.refs.every(r=>r&&
      Object.keys(r).length===2&&['post','comment','channel_message'].includes(r.kind)&&id(r.id)),
      'invalid expected source fixture');
    need(new Set(step.refs.map(r=>r.kind+':'+r.id)).size===step.refs.length,'duplicate expected fixture sources');
  }
  if (step.text!==undefined) need(typeof step.text==='string'&&step.text.trim()&&Buffer.byteLength(step.text)<=16384,
    'invalid synthetic model reply');
  return {refs:step.refs,text:step.text,legacy:step.legacy};
}
function inputFor(step,recipe) {
  if (recipe.route==='post') return recipe.comments?{include_comments:true}:{};
  if (recipe.route==='legacy') return undefined;
  const payload={};
  if (recipe.limit!==undefined) payload.limit=recipe.limit;
  if (recipe.boundary) {
    need(id(step.before),'isolated message boundary is missing');
    payload.before_message_id=step.before;
  }
  return payload;
}
function normalize(raw,entry,expected,forbidden) {
  let parsed=Object.hasOwn(raw,'json')?raw.json:undefined;
  if (Buffer.isBuffer(raw.body) && raw.reason===undefined) {
    try {parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw.body));}
    catch {parsed=null;}
  }
  return {...raw,json:parsed,complete:Buffer.isBuffer(raw.body)&&Number.isInteger(raw.status)&&
    (raw.reason===undefined||raw.reason==='complete'),template:entry.template,expected,forbidden};
}

export class ReadingTrial {
  static async open(req,definition) {
    need(req.protocol==='b23-observation/1'&&req.group==='reading'&&['nuxt','go','rust'].includes(req.target)&&
      uuid(req.trial)&&fileKey(req.run)&&token(req.siteBinding)&&digest(req.vectorSha256)&&
      Number.isFinite(Date.parse(req.openedAt))&&Object.keys(req.heads??{}).length===1,'invalid reading request');
    const pins=await json(process.env.B23_CANDIDATES_FILE);
    const site=await json(process.env.B23_SITE_FILE);
    const reading=site.reading, target=req.target, deploy=site.deployments?.[target], candidate=pins.candidates?.[target];
    need(site.isolated===true&&site.binding===req.siteBinding&&reading?.enabled===true&&(!reading.run||reading.run===req.run)&&
      pin(req.authority)&&pins.authority?.head===req.authority&&pin(req.migration)&&pins.migration?.head===req.migration&&
      pins.authority?.vector==='specifications/drafts/b23/scenarios.json'&&
      pin(candidate?.head)&&pin(candidate?.tree)&&req.heads[target]===candidate.head&&deploy?.head===candidate.head&&
      deploy?.tree===candidate.tree&&token(deploy.receipt)&&req.deploymentReceipts?.[target]===deploy.receipt&&deploy.origin,
    'unverified reading pins or site');
    const vectorPath=join(process.env.B23_AUTHORITY_TREE,pins.authority.vector);
    const bytes=await readFile(vectorPath);
    need(sha(bytes)===pins.authority.artifacts?.[pins.authority.vector],'authority vector artifact mismatch');
    const vector=JSON.parse(bytes.toString('utf8')).cases?.find(row=>row.id===req.case);
    need(vector?.scope==='each'&&sha(canonical(vector))===req.vectorSha256,'authority case fingerprint mismatch');
    const relevant=Object.entries(req.sourceBindings??{});
    need(relevant.every(([source,binding])=>token(binding)&&site.sourceBindings?.[source]===binding)&&
      new Set(relevant.map(([,binding])=>binding)).size===relevant.length,'unverified source bindings');
    need(Array.isArray(req.measurements)&&req.measurements.length>0&&new Set(req.measurements.map(m=>m.key)).size===req.measurements.length&&
      req.measurements.every(m=>Object.hasOwn(definition.checks,m.key)&&definition.checks[m.key].source===m.source&&
        Object.hasOwn(req.sourceBindings,m.source)), 'coverage measurement does not belong to this driver');
    const fixture=reading.fixtures?.[target]?.[req.case];
    need(fixture?.isolated===true&&fileKey(fixture.lease)&&fixture.disposable===true&&fixture.steps,
      'missing one-use isolated fixture');
    need(isAbsolute(reading.captureDir??'')&&(await stat(reading.captureDir)).isDirectory(),'private capture directory unavailable');
    const transportReq={...req,case:{id:req.case},trees:{[target]:candidate.tree}};
    const transportCfg={run:req.run,isolated:true,sites:{pinned:{...deploy,backend:target}},
      cases:{[target]:{[req.case]:{...fixture,site:'pinned'}}}};
    const io=new Observer(transportReq,transportCfg,[]);
    const instance=new ReadingTrial(req,reading,fixture,io);
    await write(join(reading.captureDir,'lease-'+fixture.lease+'.json'),instance.context);
    await mkdir(instance.dir,{mode:0o700});
    await write(join(instance.dir,'context.json'),instance.context);
    return instance;
  }

  constructor(req,reading,fixture,io) {
    this.req=req;
    this.io=io;
    this.dir=join(reading.captureDir,req.trial);
    this.fixture=fixture;
    this.reading=reading;
    this.context={protocol,binding:req,lease:fixture.lease};
    this.startedAt=Math.max(Date.parse(req.openedAt),Date.now());
    this.httpReceipt=randomUUID();
    this.results=new Map();
    this.wire=new Map();
    this.windows=new Map();
  }

  async trace(entry) {
    await appendFile(join(this.dir,'trace.ndjson'),JSON.stringify(entry)+'\n',{mode:0o600});
  }

  async controller() {
    if (!this.controllerReady) {
      const control=this.reading.control;
      need(control&&isAbsolute(control.path??'')&&digest(control.sha256)&&
        sha(await readFile(control.path))===control.sha256,'fixed control driver unavailable');
      this.controllerReady=control.path;
    }
    return this.controllerReady;
  }

  async control(operation,siteRequest,at) {
    const path=await this.controller();
    const input={...this.context,operation,siteRequest,...(at===undefined?{}:{at})};
    const reply=await exchange(path,input);
    const observedAt=Date.parse(reply?.observedAt);
    const effectiveAt=Date.parse(reply?.effectiveAt);
    need(same(reply?.binding,input)&&reply?.confirmed===true&&token(reply.receipt)&&
      Number.isFinite(observedAt)&&observedAt>=Date.parse(siteRequest.preparedAt)&&
      (at===undefined||observedAt>=at)&&observedAt<=Date.now(),'unconfirmed control barrier');
    await this.trace({operation,step:siteRequest.step,request:siteRequest.request,receipt:reply.receipt,observedAt});
    return {...reply,observedAt,effectiveAt};
  }

  async bytes(entry,raw) {
    if (!Buffer.isBuffer(raw.body)) return;
    const artifact={
      ...entry,status:raw.status,reason:raw.reason??'complete',headers:raw.headers,rawHeaders:raw.rawHeaders,
      headersAt:raw.headersAt,eofAt:raw.eofAt,disconnectedAt:raw.disconnectedAt,endedAt:raw.endedAt??Date.now(),
      frames:raw.frames?.map(({kind,at})=>({kind,at})),bodySha256:sha(raw.body)
    };
    const rawPath=join(this.dir,entry.request+'.body');
    await writeFile(rawPath,raw.body,{mode:0o600,flag:'wx'});
    const encoded=JSON.stringify(artifact);
    await writeFile(join(this.dir,entry.request+'.json'),encoded,{mode:0o600,flag:'wx'});
    this.wire.set(entry.step,{request:entry.request,sha256:sha(encoded),complete:artifact.reason==='complete',
      disconnected:artifact.reason==='client-disconnect'&&Number.isFinite(artifact.disconnectedAt)});
    this.windows.set(entry.step,[Date.parse(entry.dispatchedAt),artifact.endedAt]);
  }

  async timed(entry,recipe,actor,path,payload) {
    const headers={
      Accept:recipe.accept??'application/json',Authorization:'Bearer '+actor.token,'X-Request-ID':entry.request,
      'X-B12-Run':encodeURIComponent(this.req.run),'X-B12-Case':this.req.case,'X-B12-Target':this.req.target,
      'X-B12-Step':recipe.label,'X-B23-Trial':this.req.trial
    };
    const stream=openStream(this.io.site,path,headers,payload,{
      ...(recipe.heartbeat&&{onHeartbeat:at=>this.control('heartbeat',entry,at)})
    });
    let cancelled;
    if (recipe.cancel) {
      cancelled=this.control('disconnect',entry).then(()=>true,()=>false).then(async confirmed=>{
        stream.abort();
        await this.control('release',entry);
        return confirmed;
      }).catch(()=>false);
    }
    const raw=await stream.promise;
    if (cancelled && !await cancelled) raw.reason='unconfirmed-disconnect';
    return raw;
  }

  async perform(recipe) {
    const step=this.fixture.steps[recipe.label];
    need(step&&id(step.id)&&fileKey(step.actor),'dedicated fixture step missing');
    const actor=this.io.actor(step.actor);
    const payload=inputFor(step,recipe);
    const template=routes[recipe.route];
    const path=template.replace('{id}',String(step.id));
    const expected=fixtureExpected(step);
    if (expected.refs) {
      need(expected.refs.every((ref,index)=>recipe.route==='digest'?ref.kind==='channel_message':
        index===0?ref.kind==='post'&&ref.id===step.id:ref.kind==='comment'),'expected refs outside seeded shape');
    }
    const forbidden=this.fixture.forbiddenMarkers??[];
    need(Array.isArray(forbidden)&&forbidden.every(marker=>typeof marker==='string'&&marker.length>=8),
      'invalid private marker list');
    const entry={
      request:randomUUID(),step:recipe.label,gate:recipe.gate??null,cohort:step.cohort,
      method:recipe.route==='legacy'?'GET':'POST',template,path,actor:step.actor,owner:actor.userId,payload,
      preparedAt:stamp()
    };
    need(fileKey(entry.cohort),'isolated step cohort missing');
    if (recipe.sameAs) {
      const previous=this.results.get(recipe.sameAs)?.entry;
      need(previous&&previous.path===path&&previous.actor===entry.actor&&previous.owner===entry.owner&&
        previous.cohort===entry.cohort&&same(previous.payload,payload),'control request differs from original fixture');
      entry.previousRequest=previous.request;
    }
    if (recipe.after) {
      const previous=this.results.get(recipe.after);
      need(canRetryDigest(previous)&&previous.entry.path===path&&previous.entry.actor===entry.actor&&
        previous.entry.owner===entry.owner&&previous.entry.cohort===entry.cohort&&same(previous.entry.payload,payload),
        'fresh digest requires a verified 409 and original actor/boundary');
      entry.previousRequest=previous.entry.request;
    }
    await this.io.owner(step.actor);
    if (recipe.gate) await this.control('arm',entry);
    entry.dispatchedAt=stamp();
    const raw=recipe.accept||recipe.gate
      ? await this.timed(entry,recipe,actor,path,payload)
      : await this.io.http(entry.method,path,step.actor,payload,this.io.site,
          {id:entry.request,step:recipe.label,trial:this.req.trial,captureRaw:true});
    await this.bytes(entry,raw);
    let controls=true;
    if (recipe.gate && !recipe.heartbeat && !recipe.cancel) {
      try {
        const dispatched=Date.parse(entry.dispatchedAt);
        const receipt=await this.control('settle',entry,dispatched);
        const preDispatch=/before-request$|^authority-unavailable$|^unproved-before-inference$|^post-overflow-first-/.test(recipe.gate);
        need(Number.isFinite(receipt.effectiveAt)&&Number.isFinite(raw.headersAt)&&
          receipt.effectiveAt>=Date.parse(entry.preparedAt)&&
          (preDispatch?receipt.effectiveAt<=dispatched:receipt.effectiveAt>=dispatched&&receipt.effectiveAt<=raw.headersAt),
          'control effect outside required request window');
      }
      catch {controls=false;await this.trace({step:recipe.label,state:'control-unproved'});}
    }
    return {...normalize(raw,entry,expected,forbidden),entry,controls};
  }

  async observe(recipes) {
    for (const recipe of recipes) {
      try {this.results.set(recipe.label,await this.perform(recipe));}
      catch {await this.trace({step:recipe.label,state:'blocked'});}
    }
  }

  async independent(source,checks) {
    const root=this.reading.evidenceDir;
    if (!isAbsolute(root??'')) return undefined;
    let proof;
    try {proof=await json(sourcePath(root,this.req.trial,source));}
    catch {return undefined;}
    const started=Date.parse(proof?.startedAt),finished=Date.parse(proof?.finishedAt);
    if (!same(proof?.context,this.context)||proof.source!==source||
        proof.binding!==this.req.sourceBindings[source]||proof.trial!==this.req.trial||
        proof.complete!==true||!token(proof.receipt)||!Number.isFinite(started)||!Number.isFinite(finished)||
        started<Date.parse(this.req.openedAt)||started>finished||finished>Date.now()) return undefined;
    const values={};
    for (const {key,requires} of checks) {
      const state=proof.values?.[key];
      const records=proof.requestEvidence?.[key];
      if (typeof state!=='boolean'||!records||typeof records!=='object'||Array.isArray(records)) continue;
      const labels=Object.keys(records);
      if (!labels.length||state&&labels.length!==requires.length||labels.some(label=>!requires.includes(label))) continue;
      const matches=labels.every(label=>{
        const wire=this.wire.get(label), window=this.windows.get(label);
        if (!wire||(!wire.complete&&!wire.disconnected)||!window||!same(wire,records[label])) return false;
        if (state&&label.startsWith('cancel-')&&!wire.disconnected) return false;
        return started<=window[0]&&finished>=window[1];
      });
      if (matches) values[key]=state;
    }
    if (!Object.keys(values).length) return undefined;
    return {binding:proof.binding,trial:proof.trial,complete:true,receipt:proof.receipt,
      startedAt:proof.startedAt,finishedAt:proof.finishedAt,values};
  }

  async finish(definition) {
    const bySource=new Map();
    for (const {source,key} of this.req.measurements) {
      if (!bySource.has(source)) bySource.set(source,[]);
      bySource.get(source).push({key,...definition.checks[key]});
    }
    const snapshot=Object.fromEntries(this.wire);
    await write(join(this.dir,'seal.json'),{context:this.context,httpReceipt:this.httpReceipt,requests:snapshot,finishedAt:stamp()});
    if (this.reading.control) {
      try {
        const entry={request:randomUUID(),step:'seal',preparedAt:stamp(),requests:snapshot};
        await this.control('seal',entry);
      } catch {await this.trace({step:'seal',state:'blocked'});}
    }
    const evidence={};
    for (const [source,checks] of bySource) {
      if (source!=='http') {
        const proof=await this.independent(source,checks);
        if (proof) evidence[source]=proof;
        continue;
      }
      const values={};
      for (const {key,measure,requires} of checks) {
        const value=measure(label=>this.results.get(label));
        if (value===false || value===true&&requires.every(label=>this.wire.get(label)?.complete)) values[key]=value;
      }
      if (Object.keys(values).length) evidence.http={
        binding:this.req.sourceBindings.http,trial:this.req.trial,complete:true,receipt:this.httpReceipt,
        startedAt:stamp(this.startedAt),finishedAt:stamp(),values
      };
    }
    const handles=Object.values(evidence).map(p=>p.receipt);
    if (new Set(handles).size!==handles.length) {
      for (const [source,proof] of Object.entries(evidence)) {
        if (source!=='http'&&handles.filter(receipt=>receipt===proof.receipt).length>1) delete evidence[source];
      }
    }
    return evidence;
  }
}
