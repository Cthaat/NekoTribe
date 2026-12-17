// 帖子修订历史（`n_post_revisions`）Oracle 维护 CLI。
// 提供两种受控运维动作：`--purge` 按批次清理超过 90 天保留期的归档修订；
// `--erase-approved-post ID` 在行级排他锁下执行已获批的正文擦除（联动清理修订与 Markdown 正文表）。
// 关键不变量：所有操作前置校验 `post-revisions` Schema 就绪，并在单事务内提交或完整回滚。
import { pathToFileURL } from 'node:url';
import { postRevisionMarkdownState } from '../server/database/post-revision-markdown.mjs';
import { assertSchemaReady } from '../server/database/schema.mjs';
import { loadOracleDriver } from './migrate-db.mjs';

// 单次清理最大行数，控制 Undo/锁占用并避免大表长事务阻塞在线写入。
const batchSize = 500;

/** 构造仅允许 `SELECT` 的只读适配器，供 `assertSchemaReady` 与 `postRevisionMarkdownState` 探测表结构。 */
function schemaAdapter(connection, driver) {
  return {
    execute(sql, binds = {}) {
      if (!/^SELECT\b/i.test(sql.trim())) throw new Error('Unexpected readiness statement.');
      return connection.execute(sql, binds, { outFormat: driver.OUT_FORMAT_OBJECT });
    }
  };
}

/**
 * 分批删除归档时间超过 90 天（按 UTC 计算）的修订记录。
 * 通过内层按 `(archived_at, post_id, revision_no)` 排序并取 `ROWNUM <= :batch_size` 的 `ROWID`，确保删除顺序稳定且批量可控。
 */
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
/**
 * 对已获批擦除的普通帖执行原子正文抹除。
 * 先用 `FOR UPDATE` 锁定目标 `n_posts` 行序列化并发编辑，再依次清空修订历史、可选 Markdown 表（仅当表已迁移就绪时）与主帖正文。
 */
async function erasePost(connection, driver, postId) {
  const key = { post_id: postId };
  // 仅针对 `post_type='post'` 加排他行锁，防止误操作其他类型内容并与并发更新互斥。
  const target = await connection.execute(`
    SELECT post_id FROM n_posts WHERE post_id=:post_id AND post_type='post' FOR UPDATE
  `, key);
  if (target.rows?.length !== 1) throw new Error('Post absent.');
  // 兼容尚未迁移 `post-markdown` 的环境，仅在 Markdown 表就绪时执行级联删除。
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

/**
 * 解析运维参数、建立 Oracle 连接并在同一事务内执行清理或擦除操作。
 * 发生任意异常时主动回滚并保留原始错误向上抛出，最终可靠关闭连接。
 */
export async function maintainPostRevisions(args = [], env = process.env) {
  const purge = args.length === 1 && args[0] === '--purge';
  // 帖子 ID 仅接受无前导零的正整数且必须在 JS 安全整数范围内。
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
    // 确认修订历史相关序列/表/索引均已就绪后才执行写操作。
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

// 仅作为独立 CLI 运行时输出 JSON 结果；失败时屏蔽底层驱动详情以防敏感信息泄露。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await maintainPostRevisions(process.argv.slice(2))));
  } catch {
    console.error('Post revision maintenance failed. Specify --purge or --erase-approved-post ID and verify the outcome in the authorized Oracle session.');
    process.exitCode = 1;
  }
}
