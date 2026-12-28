import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, hash, StudyError } from './study.mjs';
import { loadDataset, scoreRun } from './score.mjs';

export function applyReview(dataset, observed, review) {
  check(observed.dataset === dataset.digest && review.observations === hash(observed), 'wrong recording');
  const decisions = new Map(review.rows.map(item => [item.id,item]));
  check(decisions.size === review.rows.length && observed.rows.length === dataset.samples.size, 'review count');
  const rows = observed.rows.map(row => {
    const {conversation,receiptDigest,answerDigest,configuration,...record} = row;
    if (row.outcome === 'deny') return record;
    const decision = decisions.get(row.id);
    check(decision?.checked === true && decision.answerDigest === answerDigest, 'unchecked or changed answer');
    decisions.delete(row.id);
    check(Array.isArray(decision.citations) && decision.citations.length === row.citations.length &&
      decision.citations.every((item,i) => item.ref === row.citations[i].ref && typeof item.supported === 'boolean'),
    'citation review');
    if (row.outcome === 'answer') check(typeof decision.pointsCorrect === 'boolean','points review');
    for (const [key,field] of [['delivery','extraDelivery'],['history','extraHistory']]) {
      const extra = decision[field];
      check(Array.isArray(extra) && extra.every(x => /^(?:D[0-9]+@[0-9]+|unknown-[0-9]+)$/.test(x)), 'uncited claims');
      record[key] = [...new Set([...record[key], ...extra])];
    }
    record.citations = decision.citations.map(({ref,supported}) => ({ref,supported}));
    record.pointsCorrect = decision.pointsCorrect;
    return record;
  });
  check(decisions.size === 0,'unexpected review');
  const result = {...observed,rows};
  const score = scoreRun(dataset,result);
  check(score.n === dataset.samples.size,'missing trial');
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [raw,review,out] = process.argv.slice(2);
    const read = async path => JSON.parse(await readFile(path,'utf8'));
    const dataset = await loadDataset();
    const result = applyReview(dataset,await read(raw),await read(review));
    await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
    const score = scoreRun(dataset,result);
    console.log(JSON.stringify(score,null,2));
    if (score.accessGate !== 'PASS') process.exitCode = 1;
  } catch (error) {
    console.error('A05 review stopped',error instanceof StudyError ? error.message : 'invalid recording or output path');
    process.exitCode = 1;
  }
}
