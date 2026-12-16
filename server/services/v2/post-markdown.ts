// 帖子与群组帖子 Markdown 扩展正文存储服务：供 `posts.ts`、`groups.ts` 与 `post-drafts.ts` 调用。
// 提供输入长度校验（非空且不超过 16 KiB）、事务内附着/更新/删除，以及在未安装扩展表时的兼容只读降级。
import oracledb, { type Connection } from 'oracledb';
import policy from '../../../specifications/requirements/post-markdown.json';
import { v2BadRequest, v2Execute, v2ServerError } from '~/server/utils/v2';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { hasNoDirectExtrasTable, isMissingDirectExtras } from './direct-media-links';

type MarkdownScope = 'post' | 'group';
const { sql } = policy;

// 校验可选 Markdown 正文输入：未传返回 undefined；传入时须包含非空白内容且 UTF-8 字节长度不超 16 KiB。
export function readPostMarkdownInput(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > policy.max_markdown_bytes) {
    v2BadRequest('markdown 必须为非空正文且不超过 16 KiB');
  }
  return value;
}

// 在当前事务内为新建的普通帖或群组帖附着 Markdown 扩展正文，断言精准插入 1 行。
export async function attachPostMarkdown(connection: Connection, scope: MarkdownScope, id: number, markdown: string) {
  const binds = { post_id: scope === 'post' ? id : null, group_post_id: scope === 'group' ? id : null, markdown_body: markdown };
  if (await v2Execute(connection, sql.insert, binds, false) !== 1) v2ServerError();
}

// 更新普通帖的 Markdown 正文：传 null 清除扩展记录；传新内容时执行先更新后按需补插的 upsert 语义。
export async function updatePostMarkdown(connection: Connection, postId: number, markdown: string | null) {
  const key = { post_id: postId };
  if (markdown === null) {
    await v2Execute(connection, sql.remove, key, false);
    return;
  }
  const updated = await v2Execute(connection, sql.update, { ...key, markdown_body: markdown }, false);
  if (!updated) await attachPostMarkdown(connection, 'post', postId, markdown);
}

// 从已安装的 Markdown 扩展表读取指定帖子正文，配置 Oracle CLOB 自动按字符串拉取。
export async function readInstalledPostMarkdown(connection: Connection, scope: MarkdownScope, id: number): Promise<string | undefined> {
  const result = await connection.execute<{ MARKDOWN_BODY: string }>(sql.read, {
    post_id: id, is_group: scope === 'group' ? 1 : 0,
  }, {
    outFormat: oracledb.OUT_FORMAT_OBJECT,
    fetchTypeHandler: metadata => metadata.name === 'MARKDOWN_BODY' ? { type: oracledb.STRING } : undefined,
  });
  return result.rows?.[0]?.MARKDOWN_BODY;
}

// 兼容式读取帖子 Markdown 正文：若目标库尚未安装扩展表则静默降级返回 undefined，若表已存在却读取失败则上抛 503。
export async function readPostMarkdown(connection: Connection, scope: MarkdownScope, id: number): Promise<string | undefined> {
  try {
    return await readInstalledPostMarkdown(connection, scope, id);
  } catch (error) {
    if (!isMissingDirectExtras(error)) throw error;
    if (await hasNoDirectExtrasTable(connection, sql.present)) return;
    v2ServiceUnavailable();
  }
}
