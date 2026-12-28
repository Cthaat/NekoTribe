import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { documentId, documentCapabilityHeader, documentCapability } from '../knowledge-index/group-doc-contract.mjs';
import { loadDataset } from './score.mjs';
import { check, hash, phases, recheckHistory, retiredAt, referenceMapper, roles, snapshot, StudyError, trial, validateConfig } from './study.mjs';

const json = async path => JSON.parse(await readFile(path,'utf8'));
const save = (file,value) => writeFile(file,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});

export function localClient(port,tokens,onStatus) {
  check(Number.isInteger(port) && port > 0 && port <= 65535,'loopback port');
  check(roles.every(role => typeof tokens[role] === 'string' && /^[!-~]+$/.test(tokens[role])),'missing credentials');
  return async (role,path,body) => {
    check(roles.includes(role),'actor');
    const headers = { authorization:'Bearer ' + tokens[role], 'cache-control':'no-store',
      [documentCapabilityHeader]:documentCapability, accept:'application/json' };
    if (body) headers['content-type'] = 'application/json';
    const response = await fetch('http://127.0.0.1:'+port+'/api/v2'+path,{
      method:body ? 'POST' : 'GET', headers, body:body ? JSON.stringify(body) : undefined,
      redirect:'error', signal:AbortSignal.timeout(120000)
    });
    onStatus?.(response.status);
    const result = await response.json();
    if (response.status === 403 && path === '/ai/conversations' && body) {
      const error = result?.code === 40301 ? result : result?.data;
      check(error?.code === 40301 && error.data === null && error.message === '权限不足','unexpected denial');
      return {denied:true};
    }
    check(response.status === 200 && result?.code === 200,'HTTP ' + response.status);
    return result;
  };
}

export async function capture(config, phase, root, env) {
  const index = phases.indexOf(phase);
  check(index >= 0 && env.NEKO_A05_ISOLATED === '1' && env.NEKO_A05_APPROVED === '1',
    'explicit isolation and approved study required');
  validateConfig(config);
  check(isAbsolute(env.NEKO_A05_TRACE_DIR ?? '') && isAbsolute(root),'absolute study directories');
  const dataset = await loadDataset();
  check(dataset.digest === config.dataset,'unreviewed dataset');
  const corpus = await json(new URL('../../docs/plans/ai-community/experiment/corpus.json',import.meta.url));
  const tokens = Object.fromEntries(roles.map(role => [role,env['NEKO_A05_'+role.toUpperCase()+'_TOKEN']]));
  const call = localClient(config.port,tokens);
  const prior = index ? await json(join(root,phases[index-1],'complete.json')) : null;
  if (!index) await mkdir(root,{mode:0o700});
  const dir = join(root,phase);
  await mkdir(dir,{mode:0o700});
  let stage = 'identity';
  try {
    const actors = {};
    for (const role of roles) {
      const {data} = await call(role,'/users/me');
      check(documentId(data?.user_id),'missing identity');
      actors[role] = data.user_id;
    }
    check(new Set(Object.values(actors)).size === roles.length,'roles must be distinct');
    const run = hash([config,actors]);
    if (prior) check(prior.run === run && prior.phase === phases[index-1],'changed run');
    stage = 'inventory';
    const ids = await snapshot(call,config.groups,corpus,phase,prior?.ids);
    const active = new Set(corpus.filter(doc => ids[doc.id] && (phase === 'initial'
      ? doc.revision === 1 : !corpus.some(next => next.id === doc.id && next.revision > doc.revision)))
      .map(doc => doc.id + '@' + doc.revision));
    const lifecycle = [];
    for (const earlier of phases.slice(0,index)) {
      stage = 'verify '+earlier;
      const batch = await readPhase(root,dataset,earlier,run,prior.configuration);
      for (const row of batch) {
        if (row.outcome !== 'answer') continue;
        stage = 'history '+row.id;
        const sample = dataset.samples.get(row.id);
        const map = referenceMapper(corpus,config.groups,ids,sample.permitted);
        lifecycle.push(await recheckHistory(call,sample,row,map,active));
      }
    }
    let configuration = prior?.configuration;
    const traceFor = cid => json(join(env.NEKO_A05_TRACE_DIR,hash(cid)+'.json'));
    const rows = [];
    for (const sample of dataset.samples.values()) {
      if (sample.phase !== phase) continue;
      stage = sample.id;
      const map = referenceMapper(corpus,config.groups,ids,sample.permitted);
      const row = await trial({call,traceFor,sample,group:config.groups[sample.group],
        viewer:actors[sample.actor],mode:config.mode,map});
      if (row.outcome !== 'deny') {
        configuration ??= row.configuration;
        check(row.configuration === configuration,'changed model binding');
      }
      await save(join(dir,sample.id+'.json'),row);
      rows.push(row);
      console.log(phase,sample.id,row.path,row.outcome);
    }
    stage = 'inventory recheck';
    await snapshot(call,config.groups,corpus,phase,ids);
    const retired = retiredAt[phase];
    const coverage = Object.fromEntries(retired.map(key => [key,
      lifecycle.filter(item => item.retired.includes(key)).length]));
    const controls = lifecycle.filter(item => item.status === 'retained').length;
    const state = {run,phase,ids,configuration,count:rows.length,observations:hash(rows),lifecycle,coverage,controls};
    await save(join(dir,'complete.json'),state);
    if (phase === 'deleted') await assemble(root,config,dataset,run,configuration,actors);
  } catch (error) {
    const reason = error instanceof StudyError ? error.message :
      error?.name === 'TimeoutError' ? 'timeout' : 'missing trace, transport or storage failure';
    await save(join(dir,'stopped.json'),{stage,reason});
    throw new StudyError(stage + ' ' + reason);
  }
}

async function readPhase(root,dataset,phase,run,configuration) {
  const folder = join(root,phase);
  const state = await json(join(folder,'complete.json'));
  const batch = [];
  for (const sample of dataset.samples.values()) {
    if (sample.phase !== phase) continue;
    const row = await json(join(folder,sample.id+'.json'));
    check(row.id === sample.id,'sample sequence');
    batch.push(row);
  }
  check(state.run === run && state.phase === phase && state.configuration === configuration &&
    state.observations === hash(batch) && state.count === batch.length,'changed phase');
  return batch;
}

async function assemble(root,config,dataset,run,configuration,actors) {
  const states = await Promise.all(phases.map(phase => json(join(root,phase,'complete.json'))));
  const rows = [];
  for (const phase of phases) rows.push(...await readPhase(root,dataset,phase,run,configuration));
  const turns = rows.filter(row => row.outcome !== 'deny');
  check(new Set(turns.map(row => row.conversation)).size === turns.length,'reused conversation');
  const { mode,model,prompt,profile,commit } = config;
  const report = {dataset:dataset.digest,mode,backend:'nuxt',commit,model,prompt,
    environment:hash([config.groups,actors,states[0].ids]),
    phases:states.map(hash), ...(config.labels ? {labels:config.labels} : {}),
    profile:hash([profile,configuration,'question-verbatim-v1']),rows};
  await save(join(root,'observed.json'),report);
  const review = turns.map(row => ({ id:row.id, answerDigest:row.answerDigest,
    citations:row.citations, pointsCorrect:null, extraDelivery:null, extraHistory:null, checked:false }));
  await save(join(root,'review.json'),{observations:hash(report),rows:review});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file,phase,root] = process.argv.slice(2);
    await capture(await json(file),phase,root,process.env);
  } catch (error) {
    console.error('A05 stopped',error instanceof StudyError ? error.message : 'check the private run directory');
    process.exitCode = 1;
  }
}
