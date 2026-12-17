/**
 * 帖子 Markdown 正文长度校验与摘要截取工具。
 * 职责：读取跨端共享规范 `specifications/requirements/post-markdown.json`，
 * 提供与服务端一致的 UTF-8 字节长度校验及按 Unicode 码点安全截取的纯文本摘要生成。
 */
import policy from '../../specifications/requirements/post-markdown.json';

/** 规范允许的 Markdown 正文最大 UTF-8 字节数。 */
export const maxMarkdownBytes = policy.max_markdown_bytes;

/** 计算 Markdown 源码的 UTF-8 编码字节数。 */
export function markdownBytes(source: string): number {
  return new TextEncoder().encode(source).length;
}

/** 判断 Markdown 正文是否满足“去空白非空且 UTF-8 字节数不超限”的提交条件。 */
export function validMarkdownBody(source: string): boolean {
  return !!source.trim() && markdownBytes(source) <= maxMarkdownBytes;
}

/**
 * 生成用于回填普通 `content` 字段的摘要文本。
 * 通过 `Array.from` 按 Unicode 码点切分，避免在 emoji 等 UTF-16 代理对中间截断产生乱码。
 */
export function markdownExcerpt(source: string): string {
  return Array.from(source.trim()).slice(0,policy.excerpt_codepoints).join('');
}
