/**
 * B2.3 纯文本字面链接提取与外链防注入比对器：
 * 不依赖网络或 URL 解析器，仅通过纯文本词法扫描提取原文与模型输出中的字面链接，
 * 校验模型输出未新增原文中不存在或频次超额的外部链接（翻译与摘要共用）。
 */
// B2.3 plain-text link comparison. No URL resolution or network access.
/** 匹配 `http://`、`https://` 或 `www.` 链接起始标记。 */
const linkStart = /https?:\/\/|www\./gi;
/** 右括号到对应左括号的配对映射，用于平衡 URL 内部的成对括号（如 Wikipedia 链接）。 */
const closing = new Map([[')', '('], [']', '['], ['}', '{']]);
const opening = new Set(closing.values());
/** 判断链接前缀之前是否紧邻标识符字符，避免把单词中间片段误判为链接。 */
const isWord = (value: string | undefined) => value !== undefined && /[A-Za-z0-9_.-]/.test(value);
/** 判断字符是否属于可打印 URL 主体字符（排除空白、引号、尖括号与反引号）。 */
const isBody = (value: string | undefined) => value !== undefined && /^[!-~]$/.test(value) && !"\"'<>\x60".includes(value);

/**
 * 线性提取文本中的所有字面链接 token。
 * 利用括号栈避免吞掉包裹 URL 的外层右括号，并剥离句末常见标点符号。
 */
function literalLinks(text: string): string[] {
  if (typeof text !== 'string') throw new TypeError('Expected text');
  const result: string[] = [];
  let consumed = 0;
  for (const match of text.matchAll(linkStart)) {
    const start = match.index;
    // 跳过已被上一个链接覆盖的区间，或紧跟在单词字符之后的误命中。
    if (start < consumed || isWord(text[start - 1])) continue;
    const prefixEnd = start + match[0].length;
    // 协议/www 前缀后必须紧跟主机名合法首字符（字母、数字或 IPv6 `[`）。
    if (!/[A-Za-z0-9\[]/.test(text[prefixEnd] ?? '')) continue;
    const stack: string[] = [];
    let end = prefixEnd;
    for (; isBody(text[end]); end++) {
      const char = text.charAt(end);
      if (opening.has(char)) {
        stack.push(char);
      } else if (closing.has(char)) {
        // 遇到未与内部左括号配对的右括号即终止 URL 扫描，将其留给外部文本上下文。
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

/**
 * 校验模型输出中的链接集合是否为原文链接的多重子集。
 * 当 `original` 为空字符串时，表示严禁输出任何字面外链（例如帖子摘要场景）。
 */
export function permitsTranslationLinks(original: string, output: string): boolean {
  const counts = new Map<string, number>();
  for (const token of literalLinks(original)) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const token of literalLinks(output)) {
    const count = counts.get(token) ?? 0;
    // 出现原文不存在的链接或同一链接重复次数超过原文时拒绝输出。
    if (count === 0) return false;
    counts.set(token, count - 1);
  }
  return true;
}
