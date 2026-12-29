import spec from '../../specifications/requirements/group-document-lexical-v1.json' with { type:'json' };

const bytes = text => new TextEncoder().encode(text).length;
const stop = new RegExp(spec.stop.join('|'), 'gu');

export function lexicalQuery(input) {
  if (!input.isWellFormed() || bytes(input) > spec.maxQueryBytes || /[\u0000-\u001f\u007f]/u.test(input)) return null;
  const folded = input.normalize('NFKC');
  if (bytes(folded) > spec.maxQueryBytes) return null;
  const phrase = folded.replace(/[A-Z]/g, c => c.toLowerCase()).replace(/^ +| +$/g,'');
  const seen = new Set();
  for (const word of phrase.replace(stop,' ').match(/[a-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff]+/gu) ?? []) {
    if (/^[a-z0-9]/.test(word)) seen.add(word);
    else for (let i=1; i<word.length; i++) seen.add(word.slice(i-1,i+1));
  }
  return seen.size ? { phrase, tokens:[...seen].slice(0,spec.maxTokens) } : null;
}

// Only column aliases derived from bounded integer positions enter the SQL.
export function lexicalStatement(authorized, input, limit) {
  const query = lexicalQuery(input);
  if (!query || !Number.isInteger(limit) || limit < 1 || limit > spec.maxLimit) return null;
  const binds = {full_phrase:query.phrase,row_limit:limit};
  const scores = [], terms = [];
  for (const [i,token] of query.tokens.entries()) {
    binds['k'+i] = token;
    scores.push(spec.termScore.replaceAll('@',String(i)));
    terms.push(', :k'+i+' AS k'+i);
  }
  const sql = spec.sql.join('\n').replace('#authorized#',authorized)
    .replace('#scores#',scores.join('\n    ')).replace('#terms#',terms.join(''));
  return { sql, binds };
}
