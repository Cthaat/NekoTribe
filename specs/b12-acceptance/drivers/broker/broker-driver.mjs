import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { basename, dirname, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Observer, Failed, Blocked, need } from '../backend/backend-io.mjs';
import { observe } from './broker-live.mjs';

const contract='7a5669a1151c479eb78070fc9579555ee5ca98bb';
const vectorBlob='53c439e01e51e251a46edf0b2768ba23a2a0f9d9';
const steps=[];
let req={}, label='broker.unknown', status='BLOCKED', reason, dir, path;
try {
  const chunks=[]; let size=0;
  for await(const bytes of process.stdin) {
    size+=bytes.length; need(size<=262144,'oversized batch request'); chunks.push(bytes);
  }
  req=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  need(req.group==='broker' && ['nuxt','go','rust'].includes(req.target) &&
    /^[a-z0-9_-]+$/.test(req.case?.id??'') && typeof req.run==='string' && req.run.length>0,'invalid broker request');
  label=['broker',req.target,req.case.id].join('.');
  need(isAbsolute(req.checkouts) && basename(req.checkouts)==='trees' &&
    basename(dirname(req.checkouts))===req.run,'batch output identity mismatch');
  dir=join(dirname(req.checkouts),'broker-evidence');
  need(req.heads?.contract===contract,'contract checkout pin mismatch');
  const raw=await readFile(join(req.checkouts,'contract/specifications/scenarios/notification-websocket.json'));
  const digest=createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex');
  need(digest===vectorBlob,'frozen vector file bytes differ');
  const vectors=JSON.parse(raw).brokerCases;
  const table=JSON.parse(await readFile(new URL('./coverage.json',import.meta.url),'utf8'));
  need(table.length===24 && isDeepStrictEqual(vectors.map(v=>v.id),table.map(v=>v.id)),
    'coverage inventory differs from the frozen contract');
  need(isDeepStrictEqual(req.case,vectors.find(v=>v.id===req.case.id)),'case differs from pinned vector');
  const row=table.find(v=>v.id===req.case.id);
  need(row.mode!=='static',row.gap);
  const configPath=process.env.B12_BACKEND_CONFIG;
  need(configPath && isAbsolute(configPath),'private isolated fixture configuration required');
  const cfg=JSON.parse(await readFile(configPath,'utf8'));
  await observe(new Observer(req,cfg,steps));
  status='PASS'; reason='product-generated broker observation completed';
} catch(e) {
  status=e instanceof Failed?'FAIL':'BLOCKED';
  reason=e instanceof Blocked || e instanceof Failed ? e.message : 'observer or prerequisite unavailable; inspect private run locally';
}
const observed={reason,steps:steps.length};
const record={id:label,run:req?.run??'unknown',status,observed,contract,vectorBlob,
  head:req?.heads?.[req.target]??null,tree:req?.trees?.[req.target]??null,steps};
async function save(folder) {
  path=join(folder,label+'-'+randomUUID()+'.json');
  await writeFile(path,JSON.stringify(record,null,2)+'\n',{flag:'wx',mode:0o600});
}
try {
  need(dir,'missing evidence directory');
  await mkdir(dir,{recursive:true,mode:0o700}); await save(dir);
} catch {
  if(status==='PASS') {status=record.status='BLOCKED'; observed.reason='batch evidence directory unavailable';}
  await save(await mkdtemp(join(tmpdir(),'b12-broker-')));
}
process.stdout.write(JSON.stringify({id:label,run:record.run,status,observed,evidence:path})+'\n');
process.exitCode={PASS:0,FAIL:1,BLOCKED:2}[status];
