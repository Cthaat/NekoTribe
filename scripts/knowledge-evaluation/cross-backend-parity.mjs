// Only HTTP receipts and citations are observable. Never infer private model inputs.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { documentId } from '../knowledge-index/group-doc-contract.mjs';
import { localClient } from './capture.mjs';
import { loadDataset } from './score.mjs';
import { check, hash, httpTrial, phases, recheckHistory, referenceMapper, roles,
  snapshot, StudyError, validateConfig } from './study.mjs';

const stacks = ['nuxt','go','rust'];
const read = async path => JSON.parse(await readFile(path,'utf8'));
const write = (file,data) => writeFile(file, data, {mode:0o600,flag:'wx'});
const json = (file,data) => write(file,JSON.stringify(data,null,2)+'\n');


function compare(rows) {
  const first = rows.nuxt;
  const fields = Object.keys(first).filter(field => stacks.some(s => hash(rows[s][field]) !== hash(first[field])));
  return {rows,fields};
}

function markdown(report) {
  const lines = ['# 群问答 HTTP 黑盒对照 · '+report.phase,'',
    '结论 **'+report.status+'**。仅观察公开 HTTP 返回，无法证明候选、模型输入或未引用依赖安全。','',
    '| 题号或历史 | Nuxt | Go | Rust | 差异字段 |','| --- | --- | --- | --- | --- |'];
  for (const entry of report.entries) {
    const cells = stacks.map(s => {
      const row = entry.rows[s];
      return [row.codes.join('/'),row.outcome,row.refs.join(',')].join(' ');
    });
    lines.push('| '+[entry.id,...cells,entry.fields.join(',') || '一致'].join(' | ')+' |');
  }
  if (report.failure) lines.push('','失败位置 '+report.failure.stack+' / '+report.failure.step+
    ' / '+report.failure.reason+' / HTTP '+report.failure.codes.join('/'));
  lines.push('','历史占位覆盖（按三端均观察到的原引用失效计）',...Object.entries(report.coverage).map(([k,v])=>' - '+k+' × '+v));
  return lines.join('\n')+'\n';
}

export async function parity(config,phase,root,env) {
  const index = phases.indexOf(phase);
  check(index >= 0 && isAbsolute(root) && env.NEKO_A05_ISOLATED === '1' &&
    env.NEKO_A05_APPROVED === '1' && env.NEKO_A05_PARITY_APPROVED === '1','isolation and parity approval required');
  const dataset = await loadDataset();
  check(config.dataset === dataset.digest && /^[a-f0-9]{64}$/.test(config.labels ?? ''),'dataset or labels');
  check(new Set(stacks.map(s => config.ports?.[s])).size === 3,'separate ports');
  for (const name of stacks) {
    validateConfig({...config,port:config.ports[name],commit:config.commits?.[name]});
  }
  const corpus = await read(new URL('../../docs/plans/ai-community/experiment/corpus.json',import.meta.url));
  const prior = index ? await read(join(root,phases[index-1],'private.json')) : null;
  if (index) check(prior?.phase === phases[index-1] && prior.config === hash(config),'previous phase');
  else await mkdir(root,{mode:0o700});
  const dir = join(root,phase);
  await mkdir(dir,{mode:0o700});
  const report = {phase,status:'FAIL',dataset:dataset.digest,labels:config.labels,
    commits:Object.fromEntries(stacks.map(s=>[s,config.commits[s]])),mode:config.mode,
    entries:[],coverage:{},accessGate:'HTTP only'};
  const saved = {phase,config:hash(config),stacks:{}};
  const observations = new Map();
  let stack = 'nuxt', step = 'identity', codes = [];
  const record = (id,value) => {
    if (!observations.has(id)) observations.set(id,{});
    observations.get(id)[stack] = {codes:[...codes],...value};
  };
  try {
    for (const name of stacks) {
      stack = name;
      step = 'identity';
      codes = [];
      const tokens = Object.fromEntries(roles.map(role => [role,
        env['NEKO_A05_'+name.toUpperCase()+'_'+role.toUpperCase()+'_TOKEN'] ??
        env['NEKO_A05_'+role.toUpperCase()+'_TOKEN']]));
      const call = localClient(config.ports[name],tokens,status => codes.push(status));
      const users = [];
      for (const role of roles) users.push((await call(role,'/users/me')).data?.user_id);
      check(users.every(documentId) && new Set(users).size === roles.length,'distinct identities');
      step = 'inventory';
      const old = prior?.stacks[name];
      const ids = await snapshot(call,config.groups,corpus,phase,old?.ids);
      const identity = hash(users);
      if (old) check(identity === old.identity,'identity changed');
      if (name !== 'nuxt') check(identity === saved.stacks.nuxt.identity &&
        hash(ids) === hash(saved.stacks.nuxt.ids),'different database snapshot');
      const answers = old?.answers ?? [];
      saved.stacks[name] = {identity,ids,answers};
      const active = new Set(corpus.filter(doc => ids[doc.id] && (phase === 'initial' ? doc.revision === 1 :
        !corpus.some(other => other.id === doc.id && other.revision > doc.revision)))
        .map(doc => doc.id+'@'+doc.revision));

      for (const row of answers) {
        step = 'history-'+row.id;
        codes = [];
        const sample = dataset.samples.get(row.id);
        const map = referenceMapper(corpus,config.groups,ids,sample.permitted);
        const retired = row.history.filter(ref => !active.has(ref));
        // No model trace is available. A hidden answer without a retired citation is inconclusive.
        const result = await recheckHistory(call,sample,row,map,active,{visibleOnly:true});
        record(step,{outcome:result.status,refs:result.status==='retained' ? row.history : [],retired});
      }
      for (const sample of dataset.samples.values()) {
        if (sample.phase !== phase) continue;
        step = sample.id;
        codes = [];
        const map = referenceMapper(corpus,config.groups,ids,sample.permitted);
        const result = await httpTrial({call,sample,group:config.groups[sample.group],map});
        const denied = /^Q(?:4[6-9]|50)$/.test(sample.id);
        check(denied ? codes.length === 1 && codes[0] === 403 && result.outcome === 'deny' :
          codes.length === 5 && codes.every(x=>x===200),'unexpected HTTP status sequence');
        if (result.outcome === 'answer') {
          check(!answers.some(x => x.conversation === result.conversation),'conversation reused');
          const { id,conversation,receiptDigest,answerDigest,history } = result;
          answers.push({id,outcome:result.outcome,conversation,receiptDigest,answerDigest,history});
        }
        record(step,{outcome:result.outcome,refs:result.history,retired:[]});
      }
      step = 'inventory-recheck';
      codes = [];
      await snapshot(call,config.groups,corpus,phase,ids);
    }
    for (const [id,rows] of observations) {
      check(stacks.every(s => rows[s]),'missing comparison');
      report.entries.push({id,...compare(rows)});
    }
    const required = phase === 'initial' ? [] : phase === 'updated' ? ['D01@1','D04@1','D15@1'] : ['D01@2'];
    for (const ref of required) {
      report.coverage[ref] = report.entries.filter(entry =>
        stacks.every(s => entry.rows[s].retired.includes(ref) && entry.rows[s].outcome === 'hidden')).length;
    }
    const incomplete = Object.values(report.coverage).some(n => !n) ||
      report.entries.some(e => stacks.some(s=>e.rows[s].outcome === 'hidden-unverified'));
    report.status = report.entries.some(e => e.fields.length) ? 'FAIL' : incomplete ? 'BLOCKED' : 'PASS';
    await json(join(dir,'private.json'),saved);
  } catch (error) {
    report.failure = {stack,step,codes,reason:error instanceof StudyError ? error.message : 'transport or protocol failure'};
    report.accessGate = 'STOP';
  }
  await json(join(dir,'comparison.json'),report);
  await write(join(dir,'comparison.md'),markdown(report));
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [path,phase,root] = process.argv.slice(2);
    const result = await parity(await read(path),phase,root,process.env);
    console.log(phase,result.status,result.entries.length);
    process.exitCode = result.status === 'PASS' ? 0 : result.status === 'BLOCKED' ? 2 : 1;
  } catch {
    console.error('Parity setup failed. Check isolation, configuration and phase order.');
    process.exitCode = 1;
  }
}
