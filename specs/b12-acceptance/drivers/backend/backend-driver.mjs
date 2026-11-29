#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Observer, Blocked, Failed, need } from './backend-io.mjs';
import { runCase } from './backend-cases.mjs';

const steps=[];
let req={}, status='BLOCKED', reason='batch request unavailable', label='unknown', dir;
try {
  const parts=[]; let bytes=0;
  for await(const chunk of process.stdin) {
    bytes+=chunk.length; need(bytes<=262144,'oversized batch request'); parts.push(chunk);
  }
  const input=Buffer.concat(parts).toString('utf8');
  req=JSON.parse(input);
  need(typeof req.run==='string' && req.run.length>0 && req.case &&
    [req.group,req.target,req.case.id].every(x=>typeof x==='string' && /^[a-z0-9-]+$/.test(x)), 'invalid batch request');
  label=[req.group,req.target,req.case.id].join('.');
  need(isAbsolute(req.checkouts) && basename(req.checkouts)==='trees' && basename(dirname(req.checkouts))===req.run,
    'batch output and checkout identity mismatch');
  dir=join(dirname(req.checkouts),'backend-evidence');
  need(['nuxt','go','rust'].includes(req.target) && ['http','mode'].includes(req.group),'another adapter owns this group');
  const file=process.env.B12_BACKEND_CONFIG;
  need(file && isAbsolute(file),'private B12_BACKEND_CONFIG not configured');
  let cfg;
  try { cfg=JSON.parse(await readFile(file,'utf8')); }
  catch { throw new Blocked('private fixture configuration cannot be read'); }
  const ctx=new Observer(req,cfg,steps);
  await runCase(ctx);
  status='PASS'; reason='all assertions for this backend operation observed';
} catch(e) {
  status=e instanceof Failed?'FAIL':e instanceof Blocked?'BLOCKED':'FAIL';
  reason=e instanceof Failed || e instanceof Blocked ? e.message : 'unexpected adapter or configuration error';
}
let file;
const observed={reason,operations:steps.filter(s=>s.request).length,assertions:steps.filter(s=>s.assertion).length,
  last:steps.at(-1)??{preflight:reason}};
const record={id:label,run:req?.run??'unknown',status,observed,
  head:req?.heads?.[req.target]??null,tree:req?.trees?.[req.target]??null,steps};
async function save(root) {
  file=join(root,label+'-'+randomUUID()+'.json');
  await writeFile(file,JSON.stringify(record,null,2)+'\n',{mode:0o600,flag:'wx'});
}
try {
  if(!dir) throw new Error();
  await mkdir(dir,{recursive:true,mode:0o700}); await save(dir);
} catch {
  if(status==='PASS') {status=record.status='BLOCKED'; observed.reason='batch evidence directory unavailable';}
  await save(await mkdtemp(join(tmpdir(),'b12-backend-evidence-')));
}
process.stdout.write(JSON.stringify({id:record.id,run:record.run,status,observed,evidence:file})+'\n');
process.exitCode={PASS:0,FAIL:1,BLOCKED:2}[status];
