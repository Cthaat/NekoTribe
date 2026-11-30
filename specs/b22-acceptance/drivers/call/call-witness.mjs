// Same start/finish/cancel observation-window shape as B1.3 normal media.
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { stat } from 'node:fs/promises';

export const receiptToken = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
export const bindingToken = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const stamp = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const within = (start,end,batch) => stamp(batch.openedAt)<=stamp(start) && stamp(start)<=stamp(end) && stamp(end)<=Date.now();
const scalar = value => typeof value==='boolean' || Number.isSafeInteger(value) ||
  Array.isArray(value) && value.length<=12 && value.every(Number.isSafeInteger);

async function exchange(executable, body) {
  if (typeof executable!=='string' || !isAbsolute(executable) || !(await stat(executable)).isFile()) throw new Error('collector unavailable');
  return new Promise((resolve,reject)=>{
    const env = Object.fromEntries(['PATH','SystemRoot','WINDIR','TMP','TEMP','B22_SITE_FILE','B22_CANDIDATES_FILE']
      .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
    const child=execFile(executable,[],{encoding:'utf8',timeout:30000,maxBuffer:65536,
      windowsHide:true,env},(err,stdout)=>{
      if(err) { reject(err); return; }
      try {
        const reply=JSON.parse(stdout);
        if(!same(reply.binding,body)) throw new Error('collector returned a different observation binding');
        resolve(reply);
      } catch (error) {reject(error);}
    });
    child.stdin.on('error',reject);
    child.stdin.end(JSON.stringify(body));
  });
}

export async function startWitnesses(batch, site, inputs) {
  const windows = new Map();
  const evidence = {};
  const blocked = new Set();
  const candidates = new Map();
  for (const {source,key} of batch.measurements) {
    if (source==='http'||source==='ws') continue;
    if (!candidates.has(source)) candidates.set(source,[]);
    candidates.get(source).push(key);
  }
  function body(source, phase, value) {
    return { protocol:'b22-call-witness/1',phase,run:batch.run,trial:batch.trial,case:batch.case,
      target:batch.target,authority:batch.authority,heads:batch.heads,vectorSha256:batch.vectorSha256,
      siteBinding:batch.siteBinding,deploymentReceipts:batch.deploymentReceipts,source,
      sourceBinding:batch.sourceBindings[source], keys:candidates.get(source),inputs:value };
  }
  await Promise.all([...candidates].map(async ([source])=>{
    try {
      const config = site.call?.witnesses?.[source];
      if (!bindingToken(batch.sourceBindings[source]) || config?.binding!==batch.sourceBindings[source] ||
          config?.isolated!==true) throw new Error('collector not configured');
      const executable=config.executable;
      const reply=await exchange(executable,body(source,'start',inputs));
      if (reply.status!=='ready'||!within(reply.startedAt,reply.startedAt,batch)) throw new Error('collector did not open');
      windows.set(source,{executable,startedAt:reply.startedAt});
    } catch {blocked.add(source);}
  }));
  return {
    blocked,
    available: source => windows.has(source),
    async checkpoint(source, name, refs={}) {
      const window=windows.get(source);
      if (!window) return false;
      try {
        const reply=await exchange(window.executable,body(source,'checkpoint',{name,refs,startedAt:window.startedAt}));
        return reply.status==='ready' && reply.startedAt===window.startedAt &&
          within(window.startedAt,reply.observedAt,batch) && receiptToken(reply.receipt);
      } catch {return false;}
    },
    async finish(refs) {
      await Promise.all([...windows].map(async ([source,window])=>{
        try {
          const reply=await exchange(window.executable,body(source,'finish',{...refs,startedAt:window.startedAt}));
          if(reply.status!=='observed'||reply.complete!==true||reply.windowClosed!==true||
            reply.startedAt!==window.startedAt || !within(reply.startedAt,reply.finishedAt,batch) ||
            !receiptToken(reply.receipt)) throw new Error('observation window incomplete');
          if(source==='management-audit' && !(receiptToken(reply.approvalReceipt) &&
               receiptToken(reply.invocationReceipt) && receiptToken(reply.transactionReceipt) &&
               new Set([reply.approvalReceipt,reply.invocationReceipt,reply.transactionReceipt]).size===3)) {
            throw new Error('actual approved management call not proven');
          }
          const values=Object.fromEntries(candidates.get(source).filter(key=>scalar(reply.values?.[key]))
            .map(key=>[key,reply.values[key]]));
          if(Object.keys(values).length) evidence[source]={binding:batch.sourceBindings[source],trial:batch.trial,
            complete:true,receipt:reply.receipt,startedAt:reply.startedAt,finishedAt:reply.finishedAt,values};
          else blocked.add(source);
          windows.delete(source);
        } catch {blocked.add(source);}
      }));
      if(batch.case==='call-retention-and-revocation' && !evidence['management-audit']?.values?.approvalActuallyInvokesErasure) {
        const compound=evidence['oracle-transaction'];
        if(compound) delete compound.values.hardDeleteAndErasureReplay;
      }
      return evidence;
    },
    async cancel() {
      await Promise.all([...windows].map(async ([source,window])=>{
        try {await exchange(window.executable,body(source,'cancel',{startedAt:window.startedAt}));} catch {}
      }));
    }
  };
}
