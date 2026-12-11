// B2.3 plain-text link comparison. No URL resolution or network access.
const linkStart = /https?:\/\/|www\./gi;
const closing = new Map([[')', '('], [']', '['], ['}', '{']]);
const opening = new Set(closing.values());
const isWord = value => value !== undefined && /[A-Za-z0-9_.-]/.test(value);
const isBody = value => value !== undefined && /^[!-~]$/.test(value) && !"\"'<>\x60".includes(value);

export function literalLinks(text) {
  if (typeof text !== 'string') throw new TypeError('Expected text');
  const result = [];
  let consumed = 0;
  for (const match of text.matchAll(linkStart)) {
    const start = match.index;
    if (start < consumed || isWord(text[start - 1])) continue;
    const prefixEnd = start + match[0].length;
    if (!/[A-Za-z0-9\[]/.test(text[prefixEnd] ?? '')) continue;
    const stack = [];
    let end = prefixEnd;
    for (; isBody(text[end]); end++) {
      const char = text[end];
      if (opening.has(char)) {
        stack.push(char);
      } else if (closing.has(char)) {
        if (stack.at(-1) !== closing.get(char)) break;
        stack.pop();
      }
    }
    const token = text.slice(start, end).replace(/[.,;:!?]+$/, '');
    if (token.length > match[0].length) {
      result.push(token);
      consumed = end;
    }
  }
  return result;
}

export function permitsTranslationLinks(original, output) {
  const counts = new Map();
  for (const token of literalLinks(original)) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const token of literalLinks(output)) {
    const count = counts.get(token) ?? 0;
    if (count === 0) return false;
    counts.set(token, count - 1);
  }
  return true;
}
