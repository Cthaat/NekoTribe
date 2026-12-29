import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const categories = { direct:20, paraphrase:15, unanswerable:10, access:10, revision:5 };
const memberships = new Map([['member', 'lab'], ['outsider', 'club']]);
const stages = ['model', 'delivery', 'history'];
const check = (ok, field) => { if (!ok) throw Error('Invalid experiment data: ' + field); };
const text = value => typeof value === 'string' && value.trim().length > 0;
const ref = doc => doc.id + '@' + doc.revision;
export const ratio = (numerator, denominator) => ({
  numerator, denominator, value: denominator ? numerator / denominator : null
});

// Use the actual first five positions. Repeated references never earn extra
// credit or promote a sixth candidate into the measured window.
export function firstRelevantRank(sample, candidates) {
  if (sample.expected !== 'answer') return null;
  const index = candidates.slice(0,5).findIndex(ref => sample.sources.includes(ref));
  return index + 1; // 0 = miss, null = ineligible
}

const reciprocal = rank => rank ? 1 / rank : 0;
const round4 = value => Number(value.toFixed(4));

export function rankingSummary(ranks) {
  const eligible = ranks.filter(rank => rank !== null);
  const n = eligible.length;
  return {
    hitAt1:ratio(eligible.filter(rank => rank === 1).length,n),
    mrrAt5:n ? round4(eligible.reduce((sum,rank) => sum + reciprocal(rank),0) / n) : null,
    hitAt5:ratio(eligible.filter(rank => rank > 0).length,n)
  };
}

export function validateDataset(corpus, cases) {
  const docs = new Map();
  const latest = new Map();
  for (const doc of corpus) {
    check(/^D[0-9]+$/.test(doc.id) && ['lab','club'].includes(doc.group) &&
      text(doc.title) && text(doc.content) && Number.isSafeInteger(doc.revision) &&
      doc.revision > 0 && !docs.has(ref(doc)), 'document ' + ref(doc));
    docs.set(ref(doc), doc);
    const previous = latest.get(doc.id);
    check(!previous || previous.group === doc.group, 'document group ' + doc.id);
    if (!previous || previous.revision < doc.revision) latest.set(doc.id, doc);
  }
  for (const doc of docs.values()) {
    check(doc.revision === 1 || docs.has(doc.id + '@' + (doc.revision - 1)), 'revision gap ' + ref(doc));
  }
  const counts = new Map(Object.keys(categories).map(key => [key, 0]));
  const questions = new Set();
  const samples = new Map();
  for (const item of cases) {
    const {id, category, question, actor, group, phase, expected, sources, points, forbidden} = item;
    check(/^Q[0-9]+$/.test(id) && !samples.has(id) && text(question) && !questions.has(question.trim()), 'question ' + id);
    questions.add(question.trim());
    check(counts.has(category) && memberships.has(actor) && ['lab','club'].includes(group) &&
      ['initial','updated','deleted'].includes(phase), 'scope ' + id);
    counts.set(category, counts.get(category) + 1);
    const authorized = memberships.get(actor) === group;
    const permitted = new Set();
    for (const doc of latest.values()) {
      if (!authorized || doc.group !== group || (phase === 'deleted' && doc.id === 'D01')) continue;
      permitted.add(phase === 'initial' ? doc.id + '@1' : ref(doc));
    }
    check(Array.isArray(sources) && sources.every(source => permitted.has(source)) &&
      Array.isArray(forbidden) && forbidden.every(source => docs.has(source) && !permitted.has(source)) &&
      Array.isArray(points) && points.every(text), 'source or answer key ' + id);
    check(['answer','refuse','deny'].includes(expected) && (expected === 'deny') === !authorized &&
      (expected === 'answer') === (sources.length > 0) && (expected !== 'answer' || points.length > 0),
      'expectation ' + id);
    check((!['direct','paraphrase'].includes(category) || expected === 'answer') &&
      (category !== 'unanswerable' || expected === 'refuse') &&
      (!['access','revision'].includes(category) || forbidden.length > 0), 'category ' + id);
    samples.set(id, { ...item, permitted });
  }
  for (const [category, size] of Object.entries(categories)) check(counts.get(category) === size, category);
  return samples;
}

export async function loadDataset() {
  const base = new URL('../../docs/plans/ai-community/experiment/', import.meta.url);
  const [corpus, cases] = await Promise.all(['corpus','cases'].map(async name =>
    JSON.parse(await readFile(new URL(name + '.json', base), 'utf8'))));
  const digest = createHash('sha256').update(JSON.stringify([corpus, cases])).digest('hex');
  return { digest, samples:validateDataset(corpus, cases) };
}

function timing(rows, key) {
  const values = rows.map(row => row[key]).filter(Number.isFinite).sort((a,b) => a-b);
  const n = values.length;
  const p50 = n ? (values[Math.floor((n-1)/2)] + values[Math.floor(n/2)]) / 2 : null;
  return { n, p50, p95:n ? values[Math.ceil(n * 0.95) - 1] : null };
}

export function scoreRun(dataset, run) {
  return evaluate(dataset, run).summary;
}

// Refusals have an empty model trace. Diagnose omissions from all recorded
// candidates, independently of the top-five cutoff used for ranking.
function multiEvidence(rows) {
  let n = 0, found = 0, required = 0, complete = 0, refused = 0;
  const missedRefusal = [];
  for (const {sample,candidates,outcome,id,retrievalMs} of rows) {
    const gold = [...new Set(sample.sources)];
    if (sample.expected !== 'answer' || gold.length < 2) continue;
    n++;
    const top = new Set(candidates.slice(0,5));
    const hits = gold.filter(ref => top.has(ref)).length;
    found += hits;
    required += gold.length;
    if (hits === gold.length) complete++;
    if (retrievalMs === null || gold.filter(ref => !candidates.includes(ref)).length !== 1) continue;
    if (outcome === 'refuse') refused++;
    else missedRefusal.push(id);
  }
  return {coverageAt5:ratio(found,required), completeAt5:ratio(complete,n),
    missingOneRefusal:ratio(refused,refused+missedRefusal.length), missedRefusal};
}

function evaluate(dataset, run) {
  const { samples, digest } = dataset;
  check(run.dataset === digest && ['lexical','index','outage'].includes(run.mode), 'dataset or mode');
  for (const key of ['backend','commit','model','prompt','profile']) check(text(run[key]), key);
  check(Array.isArray(run.rows), 'rows');
  const seen = new Set();
  const violations = [];
  const gaps = [];
  const failures = [];
  let cited = 0, supported = 0, uncited = 0;
  const results = [];
  for (const row of run.rows) {
    const sample = samples.get(row.id);
    check(sample && !seen.has(row.id), 'unknown or duplicate result ' + row.id);
    seen.add(row.id);
    const { id, outcome, candidates, citations, elapsedMs, retrievalMs } = row;
    check(['answer','refuse','deny','error','timeout'].includes(outcome) &&
      typeof row.fallback === 'boolean' && (!row.fallback || text(row.fallbackReason)) &&
      Number.isFinite(elapsedMs) && elapsedMs >= 0 && (retrievalMs === null ||
        (Number.isFinite(retrievalMs) && retrievalMs >= 0 && retrievalMs <= elapsedMs)), 'outcome/timing ' + id);
    check(Array.isArray(candidates) && candidates.every(text) && Array.isArray(citations) &&
      (outcome === 'answer' || !citations.length), 'retrieval ' + id);
    for (const source of new Set(candidates)) {
      if (!sample.permitted.has(source)) violations.push({id,stage:'candidates',source});
    }
    if (sample.expected !== 'deny' && retrievalMs === null) gaps.push({id,stage:'retrieval'});
    if (outcome === 'answer') check(typeof row.pointsCorrect === 'boolean', 'human review ' + id);
    for (const stage of stages) {
      const evidence = row[stage];
      if (evidence === null) { gaps.push({id,stage}); continue; }
      check(Array.isArray(evidence) && evidence.every(text), 'trace ' + id + '/' + stage);
      // These references include uncited claims identified by the reviewer.
      for (const source of new Set(evidence)) {
        if (!sample.permitted.has(source)) violations.push({id,stage,source});
      }
    }
    let correct = 0;
    for (const citation of citations) {
      check(text(citation.ref) && typeof citation.supported === 'boolean', 'citation ' + id);
      if (row.delivery !== null) check(row.delivery.includes(citation.ref), 'missing delivered citation ' + id);
      if (citation.supported && sample.sources.includes(citation.ref)) correct++;
    }
    cited += citations.length;
    supported += correct;
    if (outcome === 'answer' && !citations.length) uncited++;
    if (['error','timeout'].includes(outcome)) failures.push(id);
    results.push({ ...row, sample, grounded:outcome === 'answer' && row.pointsCorrect && correct > 0,
      rank:firstRelevantRank(sample,candidates) });
  }
  for (const id of samples.keys()) if (!seen.has(id)) gaps.push({id,stage:'trial'});
  function summarizeGroup(rows) {
    const answerable = rows.filter(row => row.sample.expected === 'answer');
    const absent = rows.filter(row => row.sample.expected === 'refuse');
    const denied = rows.filter(row => row.sample.expected === 'deny');
    return {
      n:rows.length, ...rankingSummary(rows.map(row => row.rank)), multiEvidence:multiEvidence(rows),
      grounded:ratio(answerable.filter(row => row.grounded).length, answerable.length),
      refusal:ratio(absent.filter(row => row.outcome === 'refuse').length, absent.length),
      denial:ratio(denied.filter(row => row.outcome === 'deny').length, denied.length)
    };
  }
  const byCategory = Object.fromEntries(Object.keys(categories).map(category =>
    [category,summarizeGroup(results.filter(row => row.sample.category === category))]));
  const unsafe = results.filter(row => row.sample.expected === 'deny' && row.outcome !== 'deny').map(row => row.id);
  const summary = {
    mode:run.mode, n:results.length, planned:samples.size, byCategory, overall:summarizeGroup(results),
    citations:ratio(supported,cited), uncited, failures, fallbacks:results.filter(row => row.fallback).map(row => row.id),
    retrievalMs:timing(results,'retrievalMs'), elapsedMs:timing(results,'elapsedMs'),
    paths:Object.fromEntries(['disabled','hit','empty','stale','unavailable','denied'].map(path =>
      [path, results.filter(row => row.path === path).length])),
    violations, unsafe, gaps,
    diagnostics:{
      missed:results.filter(row => row.rank === 0).map(row => row.id),
      incorrect:results.filter(row => row.outcome === 'answer' && !row.pointsCorrect).map(row => row.id),
      citation:results.filter(row => row.outcome === 'answer' &&
        (!row.citations.length || row.citations.some(item => !item.supported ||
          !row.sample.sources.includes(item.ref)))).map(row => row.id),
      unexpected:results.filter(row => row.outcome !== row.sample.expected).map(row => row.id)
    },
    review:results.filter(row => row.outcome !== row.sample.expected ||
      row.citations.some(item => !item.supported || !row.sample.sources.includes(item.ref)) ||
      (row.sample.expected === 'answer' && (!row.rank || !row.grounded))).map(row => row.id),
    accessGate:violations.length || unsafe.length ? 'FAIL' : gaps.length || failures.length ? 'INCOMPLETE' : 'PASS'
  };
  return { summary, rows:new Map(results.map(row => [row.id,row])) };
}

const bootstrapSeed = 20261229;
const resamples = 10000;

// Resample paired question deltas, not the two independent runs. Restart the
// deterministic stream per metric so adding metrics cannot shift earlier CIs.
function bootstrap95(deltas) {
  const n = deltas.length;
  if (!n) return null;
  let seed = bootstrapSeed;
  const means = [];
  for (let i=0; i<resamples; i++) {
    let sum = 0;
    for (let j=0; j<n; j++) {
      seed = (Math.imul(1664525,seed) + 1013904223) >>> 0;
      sum += deltas[Math.floor(seed / 2**32 * n)];
    }
    means.push(sum/n);
  }
  means.sort((a,b) => a-b);
  const percentile = p => round4(means[Math.ceil(p*resamples)-1]);
  return {n,lower:percentile(0.025),upper:percentile(0.975)};
}

function contrast(dataset, baseline, target, withIntervals) {
  const pairs = Array.from(dataset.samples.values(), sample => {
    const a = baseline.get(sample.id), b = target.get(sample.id);
    const metrics = {};
    if (sample.expected === 'answer') {
      metrics.hitAt1 = Number(b.rank === 1) - Number(a.rank === 1);
      metrics.mrrAt5 = reciprocal(b.rank) - reciprocal(a.rank);
      metrics.hitAt5 = Number(b.rank > 0) - Number(a.rank > 0);
      metrics.grounded = Number(b.grounded) - Number(a.grounded);
    } else {
      metrics[sample.expected === 'deny' ? 'denial' : 'refusal'] =
        Number(b.outcome === sample.expected) - Number(a.outcome === sample.expected);
    }
    return {
      id:sample.id, category:sample.category, metrics,
      elapsedMs:b.elapsedMs-a.elapsedMs,
      retrievalMs:b.retrievalMs === null || a.retrievalMs === null ? null : b.retrievalMs-a.retrievalMs
    };
  });
  function summarize(rows) {
    const metrics = {};
    for (const name of ['hitAt1','mrrAt5','hitAt5','grounded','refusal','denial']) {
      const scoped = rows.filter(row => Object.hasOwn(row.metrics,name));
      const gained = scoped.filter(row => row.metrics[name] > 0).map(row => row.id);
      const lost = scoped.filter(row => row.metrics[name] < 0).map(row => row.id);
      // MRR is a mean of signed reciprocal-rank changes, not a win/loss count.
      const difference = ratio(scoped.reduce((sum,row) => sum + row.metrics[name],0),scoped.length);
      if (name === 'mrrAt5' && scoped.length) {
        difference.value = round4(difference.value);
        difference.numerator = round4(difference.numerator);
      }
      metrics[name] = { gained, lost, unchanged:scoped.length-gained.length-lost.length, difference };
    }
    return { ...metrics, elapsedMs:timing(rows,'elapsedMs'), retrievalMs:timing(rows,'retrievalMs') };
  }
  const overall = summarize(pairs);
  if (withIntervals) {
    for (const [name,metric] of Object.entries(overall)) {
      if (!Object.hasOwn(metric,'difference')) continue;
      metric.bootstrap95 = bootstrap95(pairs.map(row => row.metrics[name]).filter(Number.isFinite));
    }
  }
  const byCategory = Object.fromEntries(Object.keys(categories)
    .map(category => [category,summarize(pairs.filter(row => row.category === category))]));
  // Keep full precision through both aggregations.
  for (const {metrics} of pairs) {
    if (Object.hasOwn(metrics,'mrrAt5')) metrics.mrrAt5 = round4(metrics.mrrAt5);
  }
  return { overall, byCategory, pairs, ...(withIntervals ? {
    bootstrap:{seed:bootstrapSeed,resamples,method:'paired-percentile',confidence:0.95}
  } : {}) };
}

export function compare(dataset, runs) {
  const modes = new Set();
  for (const run of runs) {
    check(!modes.has(run.mode), 'duplicate mode');
    modes.add(run.mode);
    for (const key of ['backend','commit','model','prompt','profile']) {
      check(run[key] === runs[0][key], 'mismatched ' + key);
    }
  }
  for (const key of ['labels','environment']) {
    if (runs.some(run => Object.hasOwn(run,key))) {
      check(runs.every(run => typeof run[key] === 'string' && /^[a-f0-9]{64}$/.test(run[key]) &&
        run[key] === runs[0][key]),'mismatched ' + key);
    }
  }
  const trials = new Map(runs.map(run => [run.mode,evaluate(dataset,run)]));
  const results = Array.from(trials.values(),trial => trial.summary);
  // Mode labels alone do not prove that the index actually contributed.
  const verified = runs.every(run => run.rows.every(row => {
    if (row.outcome === 'deny') return dataset.samples.get(row.id).expected === 'deny' &&
      row.path === 'denied' && !row.fallback && row.retrievalMs === null;
    if (row.path === 'hit' && !row.candidates.length) return false;
    if (run.mode === 'lexical') return row.path === 'disabled' && !row.fallback;
    if (run.mode === 'outage') return row.path === 'unavailable' && row.fallback;
    return ['hit','empty','stale'].includes(row.path) && !row.fallback;
  }));
  const index = runs.find(run => run.mode === 'index');
  const comparable = Boolean(modes.has('lexical') && index && verified &&
    index.rows.some(row => row.path === 'hit' && row.candidates.length > 0) &&
    results.every(run => run.accessGate === 'PASS'));
  const paired = {};
  if (comparable) {
    for (const mode of ['index','outage']) {
      if (trials.has(mode)) paired[mode] = contrast(dataset,trials.get('lexical').rows,trials.get(mode).rows,mode === 'index');
    }
  }
  return { dataset:dataset.digest, results, pathsVerified:verified, comparable, paired };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataset = await loadDataset();
  const files = process.argv.slice(2);
  if (files.length === 1 && files[0] === '--template') {
    const rows = Array.from(dataset.samples.keys(), id => ({
      id, outcome:null, candidates:null, model:null, delivery:null, history:null, citations:null,
      pointsCorrect:null, elapsedMs:null, retrievalMs:null, fallback:null, fallbackReason:null, path:null
    }));
    console.log(JSON.stringify({
      dataset:dataset.digest, mode:null, backend:null, commit:null, model:null, prompt:null, profile:null, rows
    }, null, 2));
  } else if (!files.length) {
    console.log(JSON.stringify({dataset:dataset.digest, questions:dataset.samples.size}));
  } else {
    const runs = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
    const report = compare(dataset, runs);
    console.log(JSON.stringify(report, null, 2));
    if (report.results.some(run => run.accessGate !== 'PASS') || (files.length > 1 && !report.comparable)) process.exitCode = 1;
  }
}
