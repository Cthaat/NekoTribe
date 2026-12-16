// 本文件负责普通帖子编辑（PATCH/PUT）时的旧版本快照归档写入。
// 关键不变量：调用方必须已对目标 n_posts 行加排他锁且处于未提交事务内，本模块只在正文或 Markdown 实质变化时递增版本号并落库快照。
// 上游由 posts.ts 帖子更新逻辑调用，下游写入 n_post_revisions 并协同 post-markdown.ts 保持正文与 Markdown 历史一致。

import oracledb, { type Connection } from 'oracledb';
import { readOnlyAdapter, requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Execute } from '~/server/utils/v2';
import { postRevisionMarkdownState } from '../../database/post-revision-markdown.mjs';
import { readInstalledPostMarkdown } from './post-markdown';

// 帖子修订暂存函数签名：接收待变更的正文/Markdown，返回修改前的原始内容
export type StagePostRevision = (
  connection: Connection,
  postId: number,
  edit: { content?: string; markdown?: string | null }
) => Promise<string | null>;

/** Runs with the ordinary post row locked by the PATCH/PUT transaction. */
// 在覆写普通帖子内容前，对比本次修改与当前持久化的正文/Markdown；若确有变更，则递增 post_revision_seq
// 并将修改前的快照归档至 n_post_revisions（fail-closed：归档失败统一抛 503 以避免无痕覆写）。
export const stagePostRevision: StagePostRevision = async (connection, postId, edit) => {
  await requireFeatureSchema(connection, 'post-revisions' as SchemaFeature);
  try {
    // 直接以字符串方式读取当前正文 CLOB，供变更对比并回传给调用方
    const original = await connection.execute<{ CONTENT: string | null }>(
      'SELECT content FROM n_posts WHERE post_id = :post_id',
      { post_id: postId },
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchTypeHandler: metadata => metadata.name === 'CONTENT' ? { type: oracledb.STRING } : undefined
      }
    );
    const row = original.rows?.[0];
    if (!row || (row.CONTENT !== null && typeof row.CONTENT !== 'string')) v2ServiceUnavailable();
    const oldContent = row.CONTENT;
    // 仅更新可见性、标签等元字段而未触碰正文与 Markdown 时，无需生成修订记录
    if (edit.content === undefined && edit.markdown === undefined) return oldContent;
    // 核查 Markdown 附表状态：表未安装却请求修改 markdown 时拒绝放行
    const markdownState = await postRevisionMarkdownState(readOnlyAdapter(connection));
    if (markdownState === 'absent' && edit.markdown !== undefined) v2ServiceUnavailable();
    const oldMarkdown = markdownState === 'ready'
      ? await readInstalledPostMarkdown(connection, 'post', postId) ?? null
      : null;
    if (oldMarkdown !== null && typeof oldMarkdown !== 'string') v2ServiceUnavailable();

    // 空字符串在 Oracle CLOB 中按 NULL 语义比对，避免无实质改动的重复保存刷爆修订号
    const contentChanged = edit.content !== undefined && (edit.content || null) !== oldContent;
    const markdownChanged = edit.markdown !== undefined && edit.markdown !== oldMarkdown;
    if (!contentChanged && !markdownChanged) return oldContent;

    const binds = { post_id: postId };
    // 先在已锁定的主表行上递增修订序号，并设置上限防止 NUMBER(15) 溢出
    if (await v2Execute(connection, `
      UPDATE n_posts SET post_revision_seq = post_revision_seq + 1
      WHERE post_id = :post_id AND post_revision_seq < 999999999999999
    `, binds, false) !== 1) v2ServiceUnavailable();

    // 直接在数据库侧从当前行拷贝旧版 content 与 markdown_body，规避大文本二次回传开销
    const markdown = oldMarkdown === null
      ? 'CAST(NULL AS CLOB)'
      : '(SELECT markdown_body FROM n_post_markdown WHERE post_id = :post_id)';
    if (await v2Execute(connection, `
      INSERT INTO n_post_revisions (post_id, revision_no, content, markdown, archived_at)
      SELECT post_id, post_revision_seq, content, ${markdown}, SYS_EXTRACT_UTC(SYSTIMESTAMP)
      FROM n_posts WHERE post_id = :post_id
    `, binds, false) !== 1) v2ServiceUnavailable();
    return oldContent;
  } catch {
    // 归档链路任意异常统一转为 503，保证外层编辑事务回滚而不产生无历史留痕的修改
    v2ServiceUnavailable();
  }
};
