import { pathToFileURL } from 'node:url';
import { postRevisionMarkdownState } from '../server/database/post-revision-markdown.mjs';
import { assertSchemaReady } from '../server/database/schema.mjs';
import { loadOracleDriver } from './migrate-db.mjs';

const batchSize = 500;

function schemaAdapter(connection, driver) {
  return {
    execute(sql, binds = {}) {
      if (!/^SELECT\b/i.test(sql.trim())) throw new Error('Unexpected readiness statement.');
      return connection.execute(sql, binds, { outFormat: driver.OUT_FORMAT_OBJECT });
    }
  };
}

async function purgeExpired(connection) {
  const result = await connection.execute(`
    DELETE FROM n_post_revisions
    WHERE archived_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '90' DAY
      AND ROWID IN (
        SELECT row_id FROM (
          SELECT ROWID AS row_id FROM n_post_revisions
          WHERE archived_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '90' DAY
          ORDER BY archived_at, post_id, revision_no
        ) WHERE ROWNUM <= :batch_size
      )
  `, { batch_size: batchSize }, { autoCommit: false });
  return { purged: result.rowsAffected ?? 0 };
}

// The operator invokes this only as part of an already approved body erasure.
// Shared writer locking orders erasure against concurrent PATCH/PUT.
async function erasePost(connection, driver, postId) {
  const key = { post_id: postId };
  const target = await connection.execute(`
    SELECT post_id FROM n_posts WHERE post_id=:post_id AND post_type='post' FOR UPDATE
  `, key);
  if (target.rows?.length !== 1) throw new Error('Post absent.');
  const markdownState = await postRevisionMarkdownState(schemaAdapter(connection, driver));
  await connection.execute('DELETE FROM n_post_revisions WHERE post_id=:post_id', key, { autoCommit: false });
  if (markdownState === 'ready') {
    await connection.execute('DELETE FROM n_post_markdown WHERE post_id=:post_id', key, { autoCommit: false });
  }
  const result = await connection.execute(`
    UPDATE n_posts SET content=NULL, updated_at=CURRENT_TIMESTAMP WHERE post_id=:post_id
  `, key, { autoCommit: false });
  if (result.rowsAffected !== 1) throw new Error('Post absent.');
  return { erased: true };
}

export async function maintainPostRevisions(args = [], env = process.env) {
  const purge = args.length === 1 && args[0] === '--purge';
  const postId = args.length === 2 && args[0] === '--erase-approved-post' && /^[1-9][0-9]*$/.test(args[1])
    ? Number(args[1]) : null;
  if (!purge && (postId === null || !Number.isSafeInteger(postId))) throw new Error('Invalid mode.');
  const get = name => env[`NUXT_${name}`] ?? env[name];
  const [user, password, host, port, service] = [
    'ORACLE_USER', 'ORACLE_PASSWORD', 'ORACLE_HOST', 'ORACLE_PORT', 'ORACLE_SERVICE_NAME'
  ].map(get);
  if (![user, password, host, port, service].every(Boolean)) throw new Error('Oracle configuration incomplete.');

  const imported = await loadOracleDriver();
  const driver = imported.default ?? imported;
  const connection = await driver.getConnection({ user, password, connectString: `${host}:${port}/${service}` });
  try {
    await assertSchemaReady(schemaAdapter(connection, driver), 'post-revisions');
    const result = purge ? await purgeExpired(connection) : await erasePost(connection, driver, postId);
    await connection.commit();
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { /* Preserve the original failure. */ }
    throw error;
  } finally {
    await connection.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await maintainPostRevisions(process.argv.slice(2))));
  } catch {
    console.error('Post revision maintenance failed. Specify --purge or --erase-approved-post ID and verify the outcome in the authorized Oracle session.');
    process.exitCode = 1;
  }
}
