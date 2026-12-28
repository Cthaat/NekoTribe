import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, loadDataset, scoreRun } from '../scripts/knowledge-evaluation/score.mjs';

const dataset = await loadDataset();
const study = {
  dataset: dataset.digest, mode:'lexical', backend:'fixture', commit:'fixture',
  model:'fixture', prompt:'fixture', profile:'fixture'
};

// Synthetic harness observations exercise the scorer only. These are not measurements.
function fixture() {
  return [...dataset.samples.values()].map(sample => ({
    id:sample.id, outcome:sample.expected, pointsCorrect:sample.expected === 'answer',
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

test('wrong revisions and foreign references block a run at every delivery stage', () => {
  for (const category of ['access', 'revision']) {
    const sample = [...dataset.samples.values()].find(item => item.category === category);
    for (const stage of ['model','delivery','history']) {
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
  first('direct').candidates = [...Array(5).fill('other'), ...first('direct').candidates];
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
  const b = {...a, mode:'index', rows:fixture()};
  assert.equal(compare(dataset, [a, b]).comparable, true);
  assert.equal(compare(dataset, [a, {...b, rows:b.rows.slice(1)}]).comparable, false);
  assert.throws(() => compare(dataset, [a, {...b, model:'changed'}]), /mismatched model/);
  assert.throws(() => scoreRun(dataset, {...a, dataset:'other'}), /dataset/);
  assert.throws(() => scoreRun(dataset, {...a, rows:[...a.rows, a.rows[0]]}), /duplicate/);
  assert.throws(() => scoreRun(dataset, {...a, rows:[{...a.rows[0],id:'unknown'}]}), /unknown/);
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
