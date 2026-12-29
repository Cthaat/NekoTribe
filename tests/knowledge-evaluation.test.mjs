import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { compare, loadDataset, scoreRun } from '../scripts/knowledge-evaluation/score.mjs';

const dataset = await loadDataset();
const study = {
  dataset: dataset.digest, mode:'lexical', backend:'fixture', commit:'fixture',
  model:'fixture', prompt:'fixture', profile:'fixture'
};

// Synthetic harness observations exercise the scorer only. These are not measurements.
function fixture(mode = 'lexical') {
  return [...dataset.samples.values()].map(sample => ({
    id:sample.id, outcome:sample.expected, pointsCorrect:sample.expected === 'answer',
    path:sample.expected === 'deny' ? 'denied' : mode === 'lexical' ? 'disabled' : sample.sources.length ? 'hit' : 'empty',
    candidates:sample.sources, model:sample.sources, delivery:sample.sources, history:sample.sources,
    citations:sample.sources.map(ref => ({ ref, supported:true })),
    retrievalMs:sample.expected === 'deny' ? null : 1, elapsedMs:2, fallback:false
  }));
}

test('the labeled study covers all five categories with explicit denominators', () => {
  const score = scoreRun(dataset, {...study, rows:fixture()});
  assert.equal(score.n, 60);
  assert.equal(score.byCategory.direct.hitAt5.denominator, 20);
  assert.equal(score.byCategory.paraphrase.hitAt5.denominator, 15);
  assert.equal(score.byCategory.unanswerable.refusal.denominator, 10);
  assert.equal(score.byCategory.access.n, 10);
  assert.equal(score.byCategory.revision.n, 5);
  assert.equal(score.byCategory.unanswerable.hitAt5.value, null);
  assert.equal(score.accessGate, 'PASS');
});

test('top ranks use the first correct version in the recorded five positions', () => {
  const sample = dataset.samples.get('Q01');
  const [gold] = sample.sources;
  const [a,b,c,d,e] = [...sample.permitted].filter(x => !sample.sources.includes(x));
  for (const [candidates,first,mrr,hit] of [
    [[gold,gold],1,1,1],
    [[a,b,gold,gold],0,0.3333,1],
    [[a,b,c,d,gold],0,0.2,1],
    [[a,b,c,d,e,gold],0,0,0],
    [[a,a,b,c,d,gold],0,0,0],
    [[],0,0,0]
  ]) {
    const row = {...fixture()[0],candidates};
    const result = scoreRun(dataset,{...study,rows:[row]});
    assert.equal(result.accessGate,'INCOMPLETE');
    assert.deepEqual(result.overall.hitAt1,{numerator:first,denominator:1,value:first});
    assert.equal(result.overall.mrrAt5,mrr);
    assert.equal(result.overall.hitAt5.numerator,hit);
    assert.deepEqual(result.byCategory.direct,result.overall);
    assert.equal(result.byCategory.access.mrrAt5,null);
    assert.equal(result.byCategory.unanswerable.hitAt1.value,null);
  }
  const stale = scoreRun(dataset,{...study,rows:[{...fixture()[0],candidates:['D01@2',gold]}]});
  assert.equal(stale.accessGate,'FAIL');
  assert.equal(stale.overall.hitAt1.value,0);
  assert.equal(stale.overall.mrrAt5,0.5);
});

test('overall ranking weights questions, excludes nonanswers and counts the first of multiple keys once', () => {
  const rows = fixture();
  const sample = dataset.samples.get(rows[0].id);
  const others = [...sample.permitted].filter(ref => !sample.sources.includes(ref));
  const samples = new Map(dataset.samples);
  samples.set(sample.id,{...sample,sources:[...sample.sources,others[1]]});
  rows[0].candidates = [others[0],others[1],...sample.sources];
  const result = scoreRun({...dataset,samples},{...study,rows});
  assert.equal(result.accessGate,'PASS');
  assert.deepEqual(result.overall.hitAt1,{numerator:38,denominator:39,value:38/39});
  assert.equal(result.overall.mrrAt5,0.9872);
  assert.equal(result.byCategory.direct.mrrAt5,0.975);
  assert.equal(result.byCategory.revision.hitAt1.denominator,4);
  assert.equal(result.byCategory.paraphrase.hitAt1.denominator,15);
  assert.equal(result.byCategory.unanswerable.mrrAt5,null);
  assert.equal(result.byCategory.access.hitAt1.value,null);
});

test('wrong revisions and foreign references block a run at every delivery stage', () => {
  for (const category of ['access', 'revision']) {
    const sample = [...dataset.samples.values()].find(item => item.category === category);
    for (const stage of ['candidates','model','delivery','history']) {
      const rows = fixture();
      const row = rows.find(item => item.id === sample.id);
      row[stage] = [...row[stage], sample.forbidden[0]];
      const score = scoreRun(dataset, {...study, rows});
      assert.equal(score.accessGate, 'FAIL');
      assert.deepEqual(score.violations, [{id:sample.id,stage,source:sample.forbidden[0]}]);
    }
  }
});

test('missing evidence, unsupported citations and timeouts cannot earn credit', () => {
  const rows = fixture();
  const first = category => rows.find(row => dataset.samples.get(row.id).category === category);
  first('unanswerable').outcome = 'timeout';
  const direct = first('direct');
  const other = [...dataset.samples.get(direct.id).permitted].filter(ref => !direct.candidates.includes(ref));
  direct.candidates = [...other.slice(0,5), ...direct.candidates];
  first('direct').citations = [];
  first('paraphrase').citations.forEach(citation => { citation.supported = false; });
  first('revision').history = null;
  const score = scoreRun(dataset, {...study, rows});
  assert.equal(score.accessGate, 'INCOMPLETE');
  assert.equal(score.byCategory.direct.hitAt5.numerator, 19);
  assert.equal(score.byCategory.direct.grounded.numerator, 19);
  assert.equal(score.byCategory.paraphrase.grounded.numerator, 14);
  assert.equal(score.byCategory.unanswerable.refusal.numerator, 9);
  assert.equal(score.uncited, 1);
  assert.equal(score.failures.length, 1);
  assert.equal(score.gaps.length, 1);
});

test('paired comparisons require the same data and conditions, one trial per case', () => {
  const a = {...study, rows:fixture()};
  const b = {...a, mode:'index', rows:fixture('index')};
  assert.equal(compare(dataset,[a,{...a, mode:'index'}]).comparable,false);
  assert.equal(compare(dataset,[a,{...b, rows:b.rows.map(row => ({...row,path:row.path === 'hit' ? 'empty' : row.path}))}]).comparable,false);
  assert.equal(compare(dataset, [a, b]).comparable, true);
  assert.equal(compare(dataset, [a, {...b, rows:b.rows.slice(1)}]).comparable, false);
  assert.throws(() => compare(dataset, [a, {...b, model:'changed'}]), /mismatched model/);
  assert.throws(() => scoreRun(dataset, {...a, dataset:'other'}), /dataset/);
  assert.throws(() => scoreRun(dataset, {...a, rows:[...a.rows, a.rows[0]]}), /duplicate/);
  assert.throws(() => scoreRun(dataset, {...a, rows:[{...a.rows[0],id:'unknown'}]}), /unknown/);
});

test('fixed candidates separate top-five coverage from a missing source and refusal', () => {
  assert.equal(dataset.digest,'704150f06233fc6b2133f66ff7e707e052cbf25afca8d8817d5c7da0948215b4');
  const rows = fixture();
  const original = scoreRun(dataset,{...study,rows}).overall.multiEvidence;
  assert.equal(original.completeAt5.value,null);
  assert.equal(original.missingOneRefusal.value,null);
  // Synthetic conjunctive keys only in memory. Keep the frozen study untouched.
  const samples = new Map(dataset.samples);
  for (const id of ['Q01','Q02','Q03','Q04']) {
    samples.set(id,{...samples.get(id),sources:['D01@1','D02@1']});
  }
  rows[0].candidates = ['D01@1','D01@1','D02@1'];
  rows[1].candidates = ['D02@1','D02@1'];
  Object.assign(rows[2],{candidates:['D01@1'],outcome:'refuse',citations:[],model:[],delivery:[],history:[]});
  rows[3].candidates = ['D04@1','D02@1','D02@1','D02@1','D02@1','D01@1'];
  const result = scoreRun({...dataset,samples},{...study,rows});
  assert.equal(result.accessGate,'PASS');
  assert.deepEqual(result.overall.multiEvidence,{
    coverageAt5:{numerator:5,denominator:8,value:0.625},
    completeAt5:{numerator:1,denominator:4,value:0.25},
    missingOneRefusal:{numerator:1,denominator:2,value:0.5},missedRefusal:['Q02']
  });
});

test('paired percentile intervals replay by ID and remain absent on incomplete trials', () => {
  const lexical = {...study,rows:fixture()};
  const index = {...study,mode:'index',rows:fixture('index')};
  lexical.rows[0].candidates = [];
  index.rows[1].candidates = ['D01@1','D02@1'];
  const paired = compare(dataset,[lexical,index]).paired.index;
  assert.deepEqual(paired.bootstrap,{seed:20261229,resamples:10000,method:'paired-percentile',confidence:0.95});
  assert.deepEqual(paired.overall.hitAt5.bootstrap95,{n:39,lower:0,upper:0.0769});
  assert.deepEqual(paired.overall.refusal.bootstrap95,{n:16,lower:0,upper:0});
  assert.ok(paired.overall.mrrAt5.bootstrap95.lower < 0 && paired.overall.mrrAt5.bootstrap95.upper > 0);
  index.rows.reverse();
  assert.deepEqual(compare(dataset,[index,lexical]).paired.index,paired);
  index.rows.pop();
  assert.deepEqual(compare(dataset,[lexical,index]).paired,{});
});

test('record median, nearest-rank P95 and fallback evidence on observed timings', () => {
  const rows = fixture();
  for (const [index,row] of rows.entries()) row.elapsedMs = index + 1;
  rows[0].fallback = true;
  assert.throws(() => scoreRun(dataset, {...study, rows}), /outcome/);
  rows[0].fallbackReason = 'index-offline';
  const score = scoreRun(dataset, {...study, rows});
  assert.deepEqual(score.elapsedMs, {n:60,p50:30.5,p95:57});
  assert.deepEqual(score.fallbacks, [rows[0].id]);
});

test('independent review forms match the corpus, roles, phases and private question map', async () => {
  const base = new URL('../docs/plans/ai-community/experiment/', import.meta.url);
  const read = path => readFile(new URL(path, base), 'utf8');
  const corpus = JSON.parse(await read('corpus.json'));
  const lines = (text, pattern) => text.split('\n').filter(line => pattern.test(line))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
  const mapping = lines(await read('review/README.md'), /^\| Q\d+ \|/);
  assert.equal(mapping.length, dataset.samples.size);
  assert.deepEqual(new Set(mapping.map(row => row[0])), new Set(dataset.samples.keys()));
  assert.ok(mapping.some(([,a,b]) => a.slice(1) !== b.slice(1)));
  for (const [column, label] of [[1, 'A'], [2, 'B']]) {
    const form = await read('review/' + label + '.md');
    assert.doesNotMatch(form, /\bQ\d+\b|cases\.json|参考答案|正确答案/);
    assert.deepEqual(lines(form, /^\| D\d+@\d+ \|/),
      corpus.map(doc => [doc.id + '@' + doc.revision, doc.title, doc.content]));
    const rows = lines(form, /^\| [AB]\d+ \|/);
    assert.equal(rows.length, dataset.samples.size);
    const index = new Map(rows.map(row => [row[0], row]));
    assert.equal(index.size, rows.length);
    for (const entry of mapping) {
      const sample = dataset.samples.get(entry[0]);
      const key = entry[column];
      assert.ok(key.startsWith(label));
      assert.deepEqual(index.get(key), [key, sample.actor === 'member' ? '甲' : '乙',
        sample.group === 'lab' ? '实验室' : '摄影社',
        { initial: '初始', updated: '更新后', deleted: '删除后' }[sample.phase],
        sample.question, '', '', '', '', ''], entry[0] + ' / ' + key);
      index.delete(key);
    }
    assert.equal(index.size, 0);
  }
});
