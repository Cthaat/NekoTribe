import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectLabels, freezeLabels } from './labels.mjs';
import { applyReview } from './review.mjs';
import { compare, loadDataset } from './score.mjs';
import { check, hash, phases, retiredAt, StudyError } from './study.mjs';

const modes = ['lexical','index','outage'];
const read = (...path) => readFile(join(...path),'utf8');
const json = async (...path) => JSON.parse(await read(...path));
const equal = (a,b) => hash(a) === hash(b);

// Reconstruct every expected history recheck, including uncited model inputs.
// A prior hidden answer is checked again but does not count as a new deletion.
export function verifyHistory(dataset, observed, states) {
  check(states.length === phases.length && equal(states.map(hash),observed.phases),'phase digest');
  const retired = new Set();
  const earlier = [];
  const evidence = [];
  const conversations = new Set();
  for (const [i,phase] of phases.entries()) {
    const state = states[i];
    const batch = observed.rows.filter(row => dataset.samples.get(row.id)?.phase === phase);
    check(state.phase === phase && state.run === states[0].run && state.count === batch.length &&
      state.configuration === states[0].configuration && state.observations === hash(batch),'phase '+phase);
    for (const ref of retiredAt[phase]) retired.add(ref);
    const lifecycle = earlier.map(row => {
      const lost = row.model.filter(ref => retired.has(ref));
      return {id:row.id,retired:lost,status:lost.length ? 'hidden' : 'retained'};
    });
    const controls = lifecycle.filter(row => row.status === 'retained').length;
    const coverage = Object.fromEntries(retiredAt[phase].map(ref =>
      [ref,lifecycle.filter(row => row.retired.includes(ref)).length]));
    check(equal(state.lifecycle,lifecycle) && state.controls === controls && equal(state.coverage,coverage),
      'history '+phase);
    if (i) evidence.push({phase,coverage,controls,hidden:lifecycle.length-controls});
    for (const row of batch) {
      if (row.outcome === 'deny') continue;
      check(typeof row.conversation === 'string' && row.conversation && !conversations.has(row.conversation) &&
        row.configuration === state.configuration,'conversation or binding '+row.id);
      conversations.add(row.conversation);
      check(row.model.every(ref => row.candidates.includes(ref)) && (row.outcome === 'answer') === !!row.model.length &&
        equal(row.delivery,row.citations.map(item => item.ref)) && equal(row.history,row.delivery) &&
        row.delivery.every(ref => row.model.includes(ref)) &&
        (row.outcome !== 'answer' || row.delivery.length > 0),'evidence '+row.id);
      if (row.outcome === 'answer') earlier.push(row);
    }
  }
  return evidence;
}

async function readRun(dataset, root, mode, frozen) {
  const observed = await json(root,'observed.json');
  check(observed.backend === 'nuxt' && observed.mode === mode && observed.commit === frozen.commit &&
    observed.labels === hash(frozen) && typeof observed.environment === 'string','unbound run '+mode);
  const states = await Promise.all(phases.map(phase => json(root,phase,'complete.json')));
  const evidence = verifyHistory(dataset,observed,states);
  const scored = applyReview(dataset,observed,await json(root,'decisions.json'));
  check(equal(scored,await json(root,'scored.json')),'altered scores '+mode);
  return {scored,evidence};
}

const ratio = r => r.denominator ? r.numerator+'/'+r.denominator+' ('+(100*r.value).toFixed(1)+'%)' : '—';
const delta = d => d.denominator ? (d.value > 0 ? '+' : '')+(100*d.value).toFixed(1)+' 个百分点' : '—';
const timing = t => t.n ? [t.n,t.p50.toFixed(2),t.p95.toFixed(2)].join(' / ') : '—';
const list = ids => ids.length ? ids.join('、') : '—';
const categories = { direct:'直接',paraphrase:'改写',unanswerable:'无答案',access:'权限',revision:'版本' };
const metrics = { hitAt1:'Hit@1',mrrAt5:'MRR@5',hitAt5:'Hit@5',grounded:'有据回答',refusal:'无依据拒答',denial:'权限拒绝' };

function render(frozen, report, runs) {
  const output = [
    '# 群知识问答三条件对照',
    '',
    'Nuxt 提交 ' + frozen.commit + '，题库摘要 ' + frozen.dataset + '。',
    '双人判定一致 ' + ratio(frozen.agreement.decisions) + '，双方都判可回答时来源集合一致 ' +
      ratio(frozen.agreement.sources) + '。人工裁决涉及 ' + frozen.disputed.length + ' 题。',
    '',
    '仅描述本轮样本。三轮均通过所填记录的权限与完整性检查。程序无法证明评审独立性、模型供应商执行或故障发生原因。请另附脱敏配置与受控故障日志。',
    '',
    '## 各组结果',
    '',
    '排名只统计标准可回答题，MRR@5 与 Hit@1 的分母相同。前五位未命中按零计，横线表示无适用样本。',
    '',
    '| 条件 | 题组 | 题数 | Hit@1 | MRR@5 | Hit@5 | 有据回答 | 无依据拒答 | 权限拒绝 |',
    '| --- | --- | ---: | --- | ---: | --- | --- | --- | --- |'
  ];
  const mrr = value => value === null ? '—' : value.toFixed(4);
  for (const result of report.results) {
    for (const [category,group] of Object.entries({...result.byCategory,all:result.overall})) {
      output.push('| '+[result.mode,category === 'all' ? '总计' : categories[category],group.n,
        ...Object.keys(metrics).map(key => key === 'mrrAt5' ? mrr(group[key]) : ratio(group[key]))].join(' | ')+' |');
    }
  }
  output.push('','## 多证据覆盖与拒答','',
    '只统计至少需要两个不同来源版本的题目。前五位按来源去重计分，缺一项按全部已记录候选判定。横线表示无适用观测。','',
    '| 条件 | 前五证据覆盖率 | 前五覆盖全部证据的题目占比 | 候选缺一项时拒答率 | 未拒答题号 |',
    '| --- | --- | --- | --- | --- |');
  for (const {mode,overall:{multiEvidence:m}} of report.results) {
    output.push('| '+[mode,ratio(m.coverageAt5),ratio(m.completeAt5),ratio(m.missingOneRefusal),
      list(m.missedRefusal)].join(' | ')+' |');
  }
  output.push('','## 引用、路径与耗时','','耗时栏依次为样本量、中位数、P95，单位毫秒。横线表示无适用样本。索引命中路径只表示有候选通过版本核验。','',
    '| 条件 | 引用正确 | 无引用回答 | 回退 | 检索 | 端到端 |',
    '| --- | --- | ---: | ---: | --- | --- |');
  for (const r of report.results) {
    output.push('| '+[r.mode,ratio(r.citations),r.uncited,r.fallbacks.length,timing(r.retrievalMs),
      timing(r.elapsedMs)].join(' | ')+' |');
  }
  for (const r of report.results) {
    output.push('',r.mode+' 路径计数 '+Object.entries(r.paths).map(([name,n]) => name+' '+n).join('，')+
      '。需回看 '+list(r.review)+'。');
  }
  output.push('','这些复核线索可能重叠，不用于推断错误原因。界面显示和退群后的访问控制需要另查客户端证据。','',
    '| 条件 | 前五未命中 | 事实有误或遗漏 | 无引用或存在不合格引用 | 回答状态与预期不同 |',
    '| --- | --- | --- | --- | --- |');
  for (const {mode,diagnostics:d} of report.results) {
    output.push('| '+[mode,list(d.missed),list(d.incorrect),list(d.citation),list(d.unexpected)].join(' | ')+' |');
  }
  output.push('','## 同题对照','','差值为本条件减去 lexical。改善和退步均按题号配对。MRR@5 列出平均倒数排名差，其他比率列出百分点差。耗时列统计逐题差值，负值表示更快。','',
    '| 条件 | 指标 | 改善题号 | 退步题号 | 不变题数 | 净变化 |',
    '| --- | --- | --- | --- | ---: | --- |');
  for (const [mode,{overall}] of Object.entries(report.paired)) {
    for (const [key,name] of Object.entries(metrics)) {
      const m = overall[key];
      const change = key === 'mrrAt5' ? mrr(m.difference.value) : delta(m.difference);
      output.push('| '+[mode,name,list(m.gained),list(m.lost),m.unchanged,change].join(' | ')+' |');
    }
  }
  for (const [mode,{overall}] of Object.entries(report.paired)) {
    output.push('',mode+' 检索耗时差 '+timing(overall.retrievalMs)+'，端到端耗时差 '+timing(overall.elapsedMs)+'。');
  }
  const {bootstrap,overall} = report.paired.index;
  output.push('','## index 减 lexical 的配对 Bootstrap 95% 置信区间','',
    `按适用题号有放回抽样 ${bootstrap.resamples} 次，种子 ${bootstrap.seed}。取平均差的 2.5% 与 97.5% 分位数。各项使用原始比率或排名分值，仅反映题目抽样波动。`,'',
    '| 指标 | 配对数 | 下界 | 上界 |','| --- | ---: | ---: | ---: |');
  for (const [key,name] of Object.entries(metrics)) {
    const ci = overall[key].bootstrap95;
    output.push('| '+[name,ci?.n ?? 0,mrr(ci?.lower ?? null),mrr(ci?.upper ?? null)].join(' | ')+' |');
  }
  output.push('','## 资料变更后重读','','按依赖该版本的旧回答计数，同一回答可关联多份资料。隐藏总数包含之前已失效的回答。零覆盖不证明该项通过。','',
    '| 条件 | 阶段 | 本阶段退役版本覆盖 | 隐藏总数 | 有效对照 | 缺少证据 |',
    '| --- | --- | --- | ---: | ---: | --- |');
  for (const {scored,evidence} of runs) {
    for (const {phase,coverage,hidden,controls} of evidence) {
      const missing = Object.keys(coverage).filter(ref => !coverage[ref]);
      if (!controls) missing.push('有效对照');
      output.push('| '+[scored.mode,phase,Object.entries(coverage).map(([ref,n]) => ref+' × '+n).join('、'),
        hidden,controls,list(missing)].join(' | ')+' |');
    }
  }
  return output.join('\n')+'\n';
}

export async function buildReport(packet, roots) {
  const dataset = await loadDataset();
  const labels = await collectLabels(dataset,await read(packet,'A.md'),await read(packet,'B.md'));
  const frozen = await json(packet,'freeze.json');
  check(equal(frozen,freezeLabels(labels,await json(packet,'rulings.json'),frozen.commit)),'freeze mismatch');
  const runs = [];
  for (const [i,mode] of modes.entries()) runs.push(await readRun(dataset,roots[i],mode,frozen));
  const report = compare(dataset,runs.map(run => run.scored));
  check(report.comparable,'incomplete evidence, unsafe sources or incomparable runs');
  return render(frozen,report,runs);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [packet,lexical,index,outage,out,...extra] = process.argv.slice(2);
    check(out && !extra.length,'expected review directory, three results directories and output');
    const report = await buildReport(packet,[lexical,index,outage]);
    await writeFile(out,report,{flag:'wx',mode:0o600});
  } catch (error) {
    console.error('A05 report stopped',error instanceof StudyError ? error.message : 'invalid recordings or output path');
    process.exitCode = 1;
  }
}
