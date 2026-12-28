import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectLabels, decisionSheet, freezeLabels } from '../scripts/knowledge-evaluation/labels.mjs';
import { buildReport, verifyHistory } from '../scripts/knowledge-evaluation/report.mjs';
import { applyReview } from '../scripts/knowledge-evaluation/review.mjs';
import { compare, loadDataset } from '../scripts/knowledge-evaluation/score.mjs';
import { hash, phases, retiredAt } from '../scripts/knowledge-evaluation/study.mjs';

const dataset = await loadDataset();
const samples = [...dataset.samples.values()];
const commit = '9'.repeat(40);
const base = new URL('../docs/plans/ai-community/experiment/review/',import.meta.url);
const read = name => readFile(new URL(name+'.md',base),'utf8');
const [a,b] = await Promise.all(['A','B'].map(read));

// Only in-memory synthetic decisions, never human observations.
function fill(form, reviewer, change = () => {}) {
  return form.replace('______　日期 ______　完成题数 ____',reviewer+'　日期 2026-01-03　完成题数 60')
    .replaceAll('- [ ]','- [x]').split('\n').map(line => {
      if (!/^\| [AB]\d+ \|/.test(line)) return line;
      const fields = line.split('|').map(cell => cell.trim());
      const sample = samples.find(item => item.question === fields[5]);
      const cells = [sample.expected,sample.sources.join('、') || '无','private facts','无',''];
      change(sample.id,cells);
      return fields.slice(0,6).concat(cells,'').join(' | ').trim();
    }).join('\n');
}

function confirm(collected) {
  const sheet = decisionSheet(collected);
  sheet.chair = 'chair';
  sheet.date = '2026-01-04';
  for (const row of sheet.rows) Object.assign(row,{factsAgree:true,confirmDraft:true});
  return sheet;
}

test('blank, duplicate identities, edited material and incomplete pairs cannot freeze', async () => {
  const empty = await collectLabels(dataset,a,b);
  assert.equal(empty.summary.agreement.sources.value,null);
  assert.equal(empty.summary.missing.B.length,60);
  assert.throws(() => decisionSheet(empty),/incomplete/);
  const first = fill(a,'one');
  const second = fill(b,'two');
  const partial = await collectLabels(dataset,first,fill(b,'two',(id,cells) => {
    if (id === 'Q02') cells[2] = '';
  }));
  assert.deepEqual(partial.summary.missing.B,['B26']);
  assert.equal(partial.summary.agreement.decisions.denominator,59);
  assert.throws(() => decisionSheet(partial),/incomplete/);
  assert.equal((await collectLabels(dataset,first,fill(b,'ONE'))).summary.ready,false);
  assert.equal((await collectLabels(dataset,first,second.replace('- [x]','- [ ]'))).summary.ready,false);
  await assert.rejects(collectLabels(dataset,first.replace('18:00','18:20'),second),/changed materials/);
  await assert.rejects(collectLabels(dataset,first.replace('| A02 |','| A01 |'),second),/question/);
  await assert.rejects(collectLabels(dataset,first,fill(b,'two',(_,cells) => { cells[3]='D99@1'; })),/references/);
});

test('independent agreement, consent to a frozen draft and adjudication are separate', async () => {
  const first = fill(a,'one',(id,cells) => {
    if (id === 'Q01') cells[1] = 'D01@2';
    if (id === 'Q02') cells[1] = 'D01@1,D02@1';
  });
  const second = fill(b,'two',(id,cells) => {
    if (id === 'Q01') cells[1] = 'D01@2';
    if (id === 'Q02') cells[1] = 'D02@1、D01@1';
    if (id === 'Q03') cells.splice(0,2,'refuse','无');
    if (id === 'Q04') cells[4] = 'private note';
    if (id === 'Q05') cells[1] = 'D01@1';
  });
  const data = await collectLabels(dataset,first,second);
  assert.equal(data.summary.agreement.decisions.numerator,59);
  assert.equal(data.summary.agreement.sources.denominator,38);
  assert.equal(data.summary.agreement.sources.numerator,37);
  assert.deepEqual(data.packet.rows[0].flags,['draft']);
  assert.deepEqual(data.packet.rows[1].flags,['draft']);
  assert.doesNotMatch(JSON.stringify(data.summary),/private/);
  const sheet = confirm(data);
  sheet.rows[5].factsAgree = false;
  assert.throws(() => freezeLabels(data,sheet,commit),/rationale/);
  for (const row of sheet.rows) row.reason = 'private resolution';
  const frozen = freezeLabels(data,sheet,commit);
  assert.deepEqual(frozen.disputed,['Q01','Q02','Q03','Q04','Q05','Q06']);
  assert.doesNotMatch(JSON.stringify(frozen),/private|chair/);
  sheet.rows[6].confirmDraft = false;
  assert.throws(() => freezeLabels(data,sheet,commit),/pending/);
  sheet.rows[6].confirmDraft = true;
  const digest = hash(data.packet);
  sheet.forms[0] = hash('changed');
  assert.equal(hash(data.packet),digest);
  assert.throws(() => freezeLabels(data,sheet,commit),/version/);
  sheet.forms[0] = data.packet.forms[0];
  sheet.rows[6].left.facts = 'changed';
  assert.equal(hash(data.packet),digest);
  assert.throws(() => freezeLabels(data,sheet,commit),/altered/);
});

function run(mode,labels) {
  const rows = samples.map(sample => {
    const deny = sample.expected === 'deny';
    const miss = mode === 'index' ? sample.id === 'Q02' : sample.id === 'Q01';
    const refs = miss ? [] : sample.sources;
    const outcome = miss ? 'refuse' : sample.expected;
    const fallback = !deny && mode === 'outage';
    return {id:sample.id, outcome, candidates:refs, model:refs, delivery:refs, history:refs,
      ...(deny ? {} : {conversation:'private-'+sample.id,configuration:'a'.repeat(64),answerDigest:hash(sample.id)}),
      citations:refs.map(ref => ({ref,supported:null})),
      elapsedMs:mode === 'index' ? 5 : 7, retrievalMs:deny ? null : 3,
      fallback, fallbackReason:fallback ? 'index-unavailable' : null,
      path:deny ? 'denied' : fallback ? 'unavailable' : mode === 'lexical' ? 'disabled' : refs.length ? 'hit' : 'empty'};
  });
  const states = phases.map((phase,i) => {
    const batch = rows.filter(row => dataset.samples.get(row.id).phase === phase);
    const prior = rows.filter(row => row.outcome === 'answer' &&
      phases.indexOf(dataset.samples.get(row.id).phase) < i);
    const retired = phases.slice(0,i+1).flatMap(step => retiredAt[step]);
    const lifecycle = prior.map(row => {
      const lost = row.model.filter(ref => retired.includes(ref));
      return {id:row.id,retired:lost,status:lost.length ? 'hidden' : 'retained'};
    });
    return {phase, run:hash(mode), observations:hash(batch), configuration:'a'.repeat(64), count:batch.length,
      lifecycle, coverage:Object.fromEntries(retiredAt[phase].map(ref => [ref,prior.filter(row => row.model.includes(ref)).length])),
      controls:lifecycle.filter(x => x.status === 'retained').length};
  });
  const observed = {dataset:dataset.digest,mode,backend:'nuxt',commit,model:'private-model',
    profile:hash('private'),prompt:'private-prompt',labels,environment:hash('demo'),phases:states.map(hash),rows};
  const decisions = {observations:hash(observed),rows:rows.filter(row => row.outcome !== 'deny').map(row => ({
    id:row.id,checked:true,answerDigest:row.answerDigest,extraDelivery:[],extraHistory:[],
    pointsCorrect:row.outcome === 'answer',citations:row.citations.map(({ref}) => ({ref,supported:true}))
  }))};
  return {states,observed,decisions,scored:applyReview(dataset,observed,decisions)};
}

test('paired deltas use IDs, reject mixed environments and suppress incomplete comparisons', () => {
  const lexical = run('lexical',hash(1)).scored;
  const index = run('index',hash(1)).scored;
  index.rows.reverse();
  const {overall,byCategory,pairs} = compare(dataset,[index,lexical]).paired.index;
  assert.deepEqual(overall.hitAt5.gained,['Q01']);
  assert.deepEqual(overall.grounded.lost,['Q02']);
  assert.equal(overall.grounded.difference.value,0);
  assert.equal(byCategory.access.denial.difference.denominator,5);
  assert.equal(byCategory.direct.refusal.difference.value,null);
  assert.equal(pairs.length,60);
  assert.deepEqual(overall.elapsedMs,{n:60,p50:-2,p95:-2});
  assert.equal(overall.retrievalMs.n,55);
  for (const key of ['environment','labels']) {
    assert.throws(() => compare(dataset,[lexical,{...index,[key]:hash('changed')}]),/mismatched/);
  }
  assert.deepEqual(compare(dataset,[lexical,{...index,rows:index.rows.slice(1)}]).paired,{});
  const wrong = index.rows.find(row => !row.candidates.length && row.path === 'empty');
  wrong.path = 'hit';
  assert.equal(compare(dataset,[lexical,index]).comparable,false);
});

test('pairwise rank changes keep actual magnitudes even if Hit@5 and win counts tie', () => {
  const lexical = run('lexical',hash(1)).scored;
  const index = run('index',hash(1)).scored;
  const outage = run('outage',hash(1)).scored;
  const place = (trial,id,rank) => {
    const row = trial.rows.find(row => row.id === id);
    const sample = dataset.samples.get(id);
    const other = [...sample.permitted].filter(ref => !sample.sources.includes(ref));
    row.candidates = [...other.slice(0,rank-1),sample.sources[0]];
  };
  // Limit the contrast to two direct questions with reciprocal gains of 2/3 and -1/6.
  for (const trial of [lexical,index,outage]) {
    for (const id of ['Q01','Q02']) place(trial,id,1);
    place(trial,'Q03',3);
    place(trial,'Q04',2);
  }
  place(index,'Q03',1);
  place(index,'Q04',3);
  place(outage,'Q03',5);
  place(outage,'Q04',1);
  const {paired} = compare(dataset,[outage,index,lexical]);
  const {overall,byCategory,pairs} = paired.index;
  assert.deepEqual(overall.hitAt5.gained,[]);
  assert.deepEqual(overall.hitAt5.lost,[]);
  assert.deepEqual(overall.hitAt1.gained,['Q03']);
  assert.deepEqual(overall.mrrAt5.gained,['Q03']);
  assert.deepEqual(overall.mrrAt5.lost,['Q04']);
  assert.equal(overall.mrrAt5.unchanged,37);
  assert.equal(overall.mrrAt5.difference.value,0.0128);
  assert.equal(byCategory.direct.mrrAt5.difference.value,0.025);
  assert.equal(byCategory.unanswerable.mrrAt5.difference.value,null);
  assert.equal(pairs.find(p => p.id === 'Q03').metrics.mrrAt5,0.6667);
  assert.equal(pairs.find(p => p.id === 'Q04').metrics.mrrAt5,-0.1667);
  assert.deepEqual(paired.outage.overall.mrrAt5.lost,['Q03']);
  assert.deepEqual(paired.outage.overall.hitAt1.gained,['Q04']);
  assert.equal(paired.outage.overall.mrrAt5.difference.value,0.0094);
  assert.ok(!Object.hasOwn(pairs.find(p => p.id === 'Q46').metrics,'mrrAt5'));
});

test('report replays decisions and checks phase coverage without publishing private data', async t => {
  const root = await mkdtemp(join(tmpdir(),'a05-report-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const save = (file,obj) => writeFile(file,JSON.stringify(obj));
  const A = fill(a,'one'), B = fill(b,'two');
  const collected = await collectLabels(dataset,A,B);
  const sheet = confirm(collected);
  const frozen = freezeLabels(collected,sheet,commit);
  await writeFile(join(root,'A.md'),A);
  await writeFile(join(root,'B.md'),B);
  await save(join(root,'rulings.json'),sheet);
  await save(join(root,'freeze.json'),frozen);
  const roots = [];
  for (const mode of ['lexical','index','outage']) {
    const folder = await mkdtemp(join(root,mode));
    roots.push(folder);
    const {states,observed,decisions,scored} = run(mode,hash(frozen));
    for (const state of states) {
      await mkdir(join(folder,state.phase));
      await save(join(folder,state.phase,'complete.json'),state);
    }
    await save(join(folder,'observed.json'),observed);
    await save(join(folder,'decisions.json'),decisions);
    await save(join(folder,'scored.json'),scored);
    states[2].coverage['D01@2']++;
    assert.throws(() => verifyHistory(dataset,observed,states),/phase digest/);
    assert.throws(() => verifyHistory(dataset,{...observed,phases:states.map(hash)},states),/history deleted/);
  }
  const markdown = await buildReport(root,roots);
  assert.match(markdown,/index \| Hit@5 \| Q01 \| Q02/);
  assert.ok(markdown.includes('| index | Hit@1 | Q01 | Q02 | 37 |'));
  assert.ok(markdown.includes('| index | MRR@5 | Q01 | Q02 | 37 | 0.0000 |'));
  assert.ok(markdown.includes('| outage | MRR@5 | — | — | 39 | 0.0000 |'));
  assert.ok(markdown.includes('| lexical | 总计 | 60 | 38/39 (97.4%) | 0.9744 | 38/39 (97.4%) |'));
  assert.ok(markdown.includes('| index | 无答案 | 10 | — | — | — |'));
  assert.match(markdown,/D01@2 × 1/);
  assert.doesNotMatch(markdown,/private|chair|conversation/);
  await assert.rejects(buildReport(root,roots.toReversed()),/unbound/);
  await save(join(roots[0],'scored.json'),{});
  await assert.rejects(buildReport(root,roots),/altered scores/);
});
