import oracledb, { type Connection } from 'oracledb';
import { readOnlyAdapter, requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Execute } from '~/server/utils/v2';
import { postRevisionMarkdownState } from '../../database/post-revision-markdown.mjs';
import { readInstalledPostMarkdown } from './post-markdown';

export type StagePostRevision = (
  connection: Connection,
  postId: number,
  edit: { content?: string; markdown?: string | null }
) => Promise<string | null>;

/** Runs with the ordinary post row locked by the PATCH/PUT transaction. */
export const stagePostRevision: StagePostRevision = async (connection, postId, edit) => {
  await requireFeatureSchema(connection, 'post-revisions' as SchemaFeature);
  try {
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
    if (edit.content === undefined && edit.markdown === undefined) return oldContent;
    const markdownState = await postRevisionMarkdownState(readOnlyAdapter(connection));
    if (markdownState === 'absent' && edit.markdown !== undefined) v2ServiceUnavailable();
    const oldMarkdown = markdownState === 'ready'
      ? await readInstalledPostMarkdown(connection, 'post', postId) ?? null
      : null;
    if (oldMarkdown !== null && typeof oldMarkdown !== 'string') v2ServiceUnavailable();

    const contentChanged = edit.content !== undefined && (edit.content || null) !== oldContent;
    const markdownChanged = edit.markdown !== undefined && edit.markdown !== oldMarkdown;
    if (!contentChanged && !markdownChanged) return oldContent;

    const binds = { post_id: postId };
    if (await v2Execute(connection, `
      UPDATE n_posts SET post_revision_seq = post_revision_seq + 1
      WHERE post_id = :post_id AND post_revision_seq < 999999999999999
    `, binds, false) !== 1) v2ServiceUnavailable();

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
    v2ServiceUnavailable();
  }
};
