// server/database/post-revision-markdown.mjs 的 TypeScript 类型声明。
// 用于探测帖子 Markdown 扩展表（N_POST_MARKDOWN）的当前数据库模式状态，区分“已就绪”与“明确缺失的旧版库”。
import type { SchemaAdapter } from './schema.mjs';

// 检查 N_POST_MARKDOWN 表的模式状态：返回 'ready' 表示可读写 Markdown 正文，'absent' 表示兼容旧库无此表；异常状态将抛出错误。
export function postRevisionMarkdownState(adapter: SchemaAdapter): Promise<'ready' | 'absent'>;
