import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDataset, ratio } from './score.mjs';
import { check, hash, StudyError } from './study.mjs';

const base = new URL('../../docs/plans/ai-community/experiment/',import.meta.url);
const read = path => readFile(path,'utf8');
const lines = source => source.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/).map(line => line.trimEnd());
const cells = line => line.split('|').slice(1,-1).map(cell => cell.trim());
const alias = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
const same = (a,b) => hash([...a].sort()) === hash([...b].sort());

function sources(value, references, id) {
  if (value === '无') return [];
  const refs = value.split(/[,，、\s]+/);
  check(new Set(refs).size === refs.length && refs.every(ref => references.has(ref)),id+' references');
  return refs.sort();
}

// Compare the supplied Markdown against the blank packet, including its corpus.
// Only the header, five review cells and three attestations may change.
function parseForm(label, blank, filled, references) {
  const template = lines(blank);
  const input = lines(filled);
  check(template.length === input.length,label+' layout');
  const rows = new Map();
  let header, signed = 0;
  for (const [i,line] of template.entries()) {
    const actual = input[i];
    if (line.startsWith('复核人代号 ')) {
      const match = /^复核人代号\s+(\S+)\s+日期\s+(\S+)\s+完成题数\s+(\d+|____)\s*\/\s*60$/.exec(actual);
      check(match,label+' header');
      header = { reviewer:match[1], date:match[2], count:Number(match[3]) };
    } else if (line.startsWith('- [ ] ')) {
      check(actual.replace(/^- \[[xX]\]/,'- [ ]') === line,label+' declaration');
      if (line !== actual) signed++;
    } else if (/^\| [AB]\d+ \|/.test(line)) {
      const fixed = cells(line).slice(0,5);
      const id = fixed[0];
      const row = cells(actual);
      check(id.startsWith(label) && !rows.has(id) && actual.startsWith('|') && actual.endsWith('|') &&
        row.length === 10 && fixed.every((value,j) => value === row[j]),id+' question');
      const [outcome,allowed,facts,confusing,note] = row.slice(5);
      if (!outcome || !allowed || !facts || !confusing) {
        rows.set(id,null);
        continue;
      }
      const refs = sources(allowed,references,id);
      check(['answer','refuse','deny'].includes(outcome) && (outcome === 'answer') === (refs.length > 0),
        id+' decision');
      rows.set(id,{ outcome, sources:refs, facts, confusing:sources(confusing,references,id), note });
    } else {
      check(line === actual,label+' changed materials at line '+(i+1));
    }
  }
  const count = [...rows.values()].filter(Boolean).length;
  const ready = signed === 3 && alias(header.reviewer) && date(header.date) && header.count === count &&
    count === rows.size;
  return { ...header, rows, ready, digest:hash(input) };
}

export async function collectLabels(dataset, a, b) {
  const material = name => read(new URL(name,base));
  const [corpus,templateA,templateB,mapping] = await Promise.all([
    'corpus.json','review/A.md','review/B.md','review/README.md'
  ].map(material));
  const refs = new Set(JSON.parse(corpus).map(doc => doc.id+'@'+doc.revision));
  const A = parseForm('A',templateA,a,refs);
  const B = parseForm('B',templateB,b,refs);
  const pairs = lines(mapping).filter(line => /^\| Q\d+ \|/.test(line)).map(line => cells(line).slice(0,3));
  for (const [i,keys] of [dataset.samples,A.rows,B.rows].entries()) {
    const ids = pairs.map(pair => pair[i]);
    check(ids.length === keys.size && new Set(ids).size === ids.length && ids.every(id => keys.has(id)),
      'incomplete question map');
  }
  const missing = { A:[], B:[] };
  const rows = [];
  let decisions = 0, both = 0, matches = 0;
  for (const [id,first,second] of pairs) {
    const left = A.rows.get(first), right = B.rows.get(second);
    if (!left) missing.A.push(first);
    if (!right) missing.B.push(second);
    if (!left || !right) continue;
    if (left.outcome === right.outcome) decisions++;
    if (left.outcome === 'answer' && right.outcome === 'answer') {
      both++;
      if (same(left.sources,right.sources)) matches++;
    }
    const {expected,sources,points,forbidden} = dataset.samples.get(id);
    const flags = [];
    if (left.outcome !== right.outcome) flags.push('decision');
    if (!same(left.sources,right.sources)) flags.push('sources');
    if ([left,right].some(item => item.outcome !== expected || !same(item.sources,sources))) flags.push('draft');
    if ([left,right].some(item => item.note && item.note !== '无')) flags.push('ambiguity');
    rows.push({id, first, second, left, right, draft:{expected,sources,points,forbidden}, flags});
  }
  const ready = A.ready && B.ready && A.reviewer.toLowerCase() !== B.reviewer.toLowerCase();
  const agreement = { decisions:ratio(decisions,rows.length), sources:ratio(matches,both) };
  const summary = { ready, missing, agreement, flagged:rows.filter(row => row.flags.length).length };
  return { summary, dates:[A.date,B.date], packet:{
    dataset:dataset.digest, forms:[A.digest,B.digest], rows
  }};
}

export function decisionSheet({summary,packet}) {
  check(summary.ready,'incomplete forms, declarations or reviewer aliases');
  // Keep nested opinions and source lists independent from the reviewed originals.
  const copy = structuredClone(packet);
  return { ...copy, chair:'', date:'', rows:copy.rows.map(row => ({
    ...row, factsAgree:null, confirmDraft:false, reason:''
  }))};
}

// A human adjudicates every row. Changed labels need a revised dataset and review.
export function freezeLabels(collected, sheet, commit) {
  const {summary,packet,dates} = collected;
  check(summary.ready && alias(sheet.chair) && date(sheet.date) && dates.every(d => d <= sheet.date),
    'chair or review dates');
  check(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit),'study commit');
  check(sheet.dataset === packet.dataset && hash(sheet.forms) === hash(packet.forms) &&
    sheet.rows.length === packet.rows.length,'review version');
  const disputed = [];
  for (const [i,row] of packet.rows.entries()) {
    const {factsAgree,confirmDraft,reason,...original} = sheet.rows[i];
    check(hash(original) === hash(row),row.id+' altered review');
    check(typeof factsAgree === 'boolean' && confirmDraft === true && typeof reason === 'string',
      row.id+' pending adjudication');
    if (row.flags.length || !factsAgree) {
      check(reason.trim().length > 0 && reason.trim() !== '无',row.id+' missing rationale');
      disputed.push(row.id);
    }
  }
  return { version:'a05-labels/1', commit, dataset:packet.dataset, forms:packet.forms,
    decisions:hash(sheet), count:packet.rows.length, agreement:summary.agreement, disputed };
}

async function main([action,first,second,...args]) {
  const lengths = new Map([['check',0],['prepare',1],['freeze',3]]);
  check(lengths.get(action) === args.length && first && second,'arguments');
  const collected = await collectLabels(await loadDataset(),await read(first),await read(second));
  console.log(JSON.stringify(collected.summary));
  if (action === 'check') {
    if (!collected.summary.ready) process.exitCode = 1;
    return;
  }
  const output = action === 'prepare' ? decisionSheet(collected)
    : freezeLabels(collected,JSON.parse(await read(args[0])),args[1]);
  await writeFile(args.at(-1),JSON.stringify(output,null,2)+'\n',{flag:'wx',mode:0o600});
  if (action === 'freeze') console.log(JSON.stringify({labels:hash(output)}));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error('A05 labels stopped',error instanceof StudyError ? error.message : 'invalid materials or output path');
    process.exitCode = 1;
  });
}
