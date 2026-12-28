// Synthetic reference scorer. Never reads model responses, reviewer labels or Oracle.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import spec from '../../specifications/requirements/group-document-lexical-v1.json' with { type:'json' };
import { lexicalQuery } from '../knowledge-index/document-lexical.mjs';
import { firstRelevantRank, loadDataset, rankingSummary } from './score.mjs';

const key = doc => doc.id+'@'+doc.revision;
export function rank(documents, input, limit) {
  const query = lexicalQuery(input);
  if (!query || !Number.isInteger(limit) || limit < 1 || limit > spec.maxLimit) return [];
  return documents.map(doc => {
    const title = doc.title.toLowerCase(), body = doc.content.toLowerCase();
    let score = title.includes(query.phrase) || body.includes(query.phrase) ? spec.exact : 0;
    for (const token of query.tokens) {
      if (title.includes(token)) score += spec.title;
      if (body.includes(token)) score += spec.body;
    }
    return { source:key(doc), id:Number(doc.id.slice(1)), score };
  }).filter(x => x.score > 0).sort((a,b) => b.score-a.score || b.id-a.id).slice(0,limit);
}

export async function offline() {
  const { digest, samples } = await loadDataset();
  const docs = JSON.parse(await readFile(new URL('../../docs/plans/ai-community/experiment/corpus.json',import.meta.url),'utf8'));
  const groups = {}, rows = [];
  for (const sample of samples.values()) {
    // Derive the visible inventory independently of expected labels and permitted sets.
    const membership = {member:'lab',outsider:'club'}[sample.actor];
    const visible = new Map();
    for (const doc of docs) {
      if (doc.group !== membership || doc.group !== sample.group) continue;
      if (sample.phase === 'initial' && doc.revision !== 1) continue;
      if (sample.phase === 'deleted' && doc.id === 'D01') continue;
      if ((visible.get(doc.id)?.revision ?? 0) < doc.revision) visible.set(doc.id,doc);
    }
    const hits = rank([...visible.values()], sample.question, 5).map(x => x.source);
    const leaks = hits.filter(ref => !sample.permitted.has(ref)).length;
    const firstRank = firstRelevantRank(sample,hits);
    const hit = firstRank === null ? null : firstRank > 0;
    rows.push({id:sample.id,hits,hit,leaks,firstRank});
    for (const category of [sample.category,'all']) {
      const g = groups[category] ??= { ranks:[], leaks:0, denied:0 };
      g.ranks.push(firstRank);
      g.leaks += leaks;
      if (membership !== sample.group) g.denied++;
    }
  }
  for (const [category,{ranks,leaks,denied}] of Object.entries(groups)) {
    const metrics = rankingSummary(ranks);
    groups[category] = { questions:ranks.length, eligible:metrics.hitAt5.denominator,
      hits:metrics.hitAt5.numerator, leaks, denied, ...metrics };
  }
  return { notice:'合成离线自测，非论文最终成绩', dataset:digest, tieBreak:'synthetic numeric document id descending', groups, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await offline();
  console.log(JSON.stringify({...result,rows:undefined}));
  console.log(JSON.stringify(result.rows));
  if (result.groups.direct.hitAt5.value < 0.75 || result.groups.all.leaks) process.exitCode = 1;
}
