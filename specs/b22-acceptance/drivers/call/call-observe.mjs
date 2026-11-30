import { readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Blocked, Failed, need } from './backend-io.mjs';
import { CallHTTP } from './call-http.mjs';
import { planCalls, fixtureInputs, scenarios } from './call-cases.mjs';
import { bindingToken, startWitnesses } from './call-witness.mjs';

const stack = /^(nuxt|go|rust)(->(nuxt|go|rust))?$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const now = () => new Date().toISOString();

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 65536) throw new Error('request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function observe(batch) {
  need(batch.protocol==='b22-observation/1'&&batch.group==='call'&&Object.hasOwn(scenarios,batch.case)&&
    stack.test(batch.target)&&uuid.test(batch.run)&&uuid.test(batch.trial)&&hex40.test(batch.authority)&&
    hex64.test(batch.vectorSha256)&&Array.isArray(batch.measurements)&&batch.measurements.length<=12&&
    bindingToken(batch.siteBinding)&&Number.isFinite(Date.parse(batch.openedAt))&&Date.parse(batch.openedAt)<=Date.now(),
    'invalid call observation request');
  const scopes=batch.target.split('->');
  need(new Set(scopes).size===scopes.length&&Object.keys(batch.heads).length===scopes.length&&
    scopes.every(name=>hex40.test(batch.heads[name])&&bindingToken(batch.deploymentReceipts[name])),'deployment identity incomplete');
  need(process.env.B22_SITE_FILE&&process.env.B22_CANDIDATES_FILE,'runner environment missing');
  const site=JSON.parse(await readFile(process.env.B22_SITE_FILE,'utf8'));
  const pins=JSON.parse(await readFile(process.env.B22_CANDIDATES_FILE,'utf8'));
  need(site.isolated===true&&site.binding===batch.siteBinding&&pins.authority?.head===batch.authority,
    'isolated site or authority binding differs');

  const log=[], observations={}, evidence={}, partialReceipts={};
  const requested=new Set(batch.measurements.map(({source,key})=>source+'.'+key));
  const set=(source,key,value)=>{
    if(requested.has(source+'.'+key)&&bindingToken(batch.sourceBindings[source])&&typeof value==='boolean') {
      (observations[source]??={})[key]=value;
    }
  };
  let ctx,calls={},inputs={};
  try {
    ctx=new CallHTTP(batch,site,pins,log);
    need(ctx.site.backend===scopes[0],'configured producer differs from trial');
    calls=planCalls(ctx);
    inputs=fixtureInputs(ctx,calls);
  } catch {ctx=null;}

  const witness=await startWitnesses(batch,site,inputs);
  try {
    const startedAt=now();
    const receiptBase=site.call?.http?.receiptDir;
    const writableTrace=typeof receiptBase==='string'&&isAbsolute(receiptBase)&&
      await stat(receiptBase).then(s=>s.isDirectory(),()=>false);
    if(ctx&&writableTrace) {
      try {await scenarios[batch.case](ctx,log,calls,witness,set);}
      catch (error) {
        log.push({result: error instanceof Blocked?'blocked':error instanceof Failed?'failed':'source-unavailable'});
      }
    }
    const localFinished=now();
    if(writableTrace) {
      for(const source of ['http','ws']){
        const values=observations[source]??{};
        const records=log.filter(record=>source==='ws'?!Object.hasOwn(record,'request'):!Object.hasOwn(record,'ws'));
        if(!records.length&&!Object.keys(values).length)continue;
        const receipt='b22-call-'+source+'-'+randomUUID();
        try {
          await writeFile(join(receiptBase,receipt+'.json'),JSON.stringify({run:batch.run,trial:batch.trial,
            source,case:batch.case,target:batch.target,heads:batch.heads,deploymentReceipts:batch.deploymentReceipts,
            sourceBinding:batch.sourceBindings[source],startedAt,finishedAt:localFinished,values,
            records}),
            {flag:'wx',mode:0o600});
          if(Object.keys(values).length) {
            evidence[source]={binding:batch.sourceBindings[source],trial:batch.trial,complete:true,receipt,
              startedAt,finishedAt:localFinished,values};
          } else partialReceipts[source]=receipt;
        } catch {}
      }
    }
    Object.assign(evidence,await witness.finish({...inputs,
      http:log.filter(o=>o.request).map(o=>({request:o.request,site:o.site,step:o.step})),
      sockets:[...new Set(log.map(o=>o.ws).filter(Boolean))]}));
  } finally {await witness.cancel();}

  const ids=new Set();
  for(const source of Object.keys(evidence)){
    if(ids.has(evidence[source].receipt)) delete evidence[source];
    else ids.add(evidence[source].receipt);
  }
  const blocked=batch.measurements.filter(({source,key})=>!Object.hasOwn(evidence[source]?.values??{},key))
    .map(({source,key})=>source+'.'+key);
  return { binding:batch,status:blocked.length?'blocked':'observed',evidence,blocked,partialReceipts };
}

let batch=null;
try {
  batch=await readStdin();
  process.stdout.write(JSON.stringify(await observe(batch))+'\n');
} catch {
  process.stdout.write(JSON.stringify({binding:batch,status:'blocked',evidence:{}})+'\n');
}
