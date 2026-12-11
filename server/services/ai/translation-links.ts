// B2.3 plain-text link comparison. No URL resolution or network access.
const linkStart = /https?:\/\/|www\./gi;
const closing = new Map([[')', '('], [']', '['], ['}', '{']]);
const opening = new Set(closing.values());
const isWord = (value: string | undefined) => value !== undefined && /[A-Za-z0-9_.-]/.test(value);
const isBody = (value: string | undefined) => value !== undefined && /^[!-~]$/.test(value) && !"\"'<>\x60".includes(value);

function literalLinks(text: string): string[] {
  if (typeof text !== 'string') throw new TypeError('Expected text');
  const result: string[] = [];
  let consumed = 0;
  for (const match of text.matchAll(linkStart)) {
    const start = match.index;
    if (start < consumed || isWord(text[start - 1])) continue;
    const prefixEnd = start + match[0].length;
    if (!/[A-Za-z0-9\[]/.test(text[prefixEnd] ?? '')) continue;
    const stack: string[] = [];
    let end = prefixEnd;
    for (; isBody(text[end]); end++) {
      const char = text.charAt(end);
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

export function permitsTranslationLinks(original: string, output: string): boolean {
  const counts = new Map<string, number>();
  for (const token of literalLinks(original)) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const token of literalLinks(output)) {
    const count = counts.get(token) ?? 0;
    if (count === 0) return false;
    counts.set(token, count - 1);
  }
  return true;
}
