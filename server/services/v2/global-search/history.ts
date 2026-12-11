import type { Connection } from 'oracledb';
import { v2Execute, v2One, v2Rows, v2Throw } from '../../../utils/v2';
import type { HistoryKey } from './protocol';

const table = 'N_USER_SEARCH_HISTORY';
const timestampFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';

function unavailable(): never { return v2Throw(503, '搜索历史暂不可用', 50301); }

// The 225 deployment does not register the candidate's migrations. Check the frozen
// 230 physical catalog here; only the separately deployed migration may create it.
export async function requireHistory(connection: Connection) {
  try {
    const columns = await v2Rows(connection, `SELECT column_name, data_type, data_precision, data_scale,
      char_length, char_used, nullable, data_default FROM user_tab_columns
      WHERE table_name = :name AND USER = SYS_CONTEXT('USERENV','CURRENT_SCHEMA')`, { name: table });
    const byName = new Map(columns.map(row => [row.COLUMN_NAME, row]));
    const owner = byName.get('USER_ID');
    const time = byName.get('UPDATED_AT');
    if (owner?.DATA_TYPE !== 'NUMBER' || owner.DATA_PRECISION !== 10 || owner.DATA_SCALE !== 0 ||
        owner.NULLABLE !== 'N' || owner.DATA_DEFAULT != null ||
        time?.DATA_TYPE !== 'TIMESTAMP(6)' || time.NULLABLE !== 'N' ||
        String(time.DATA_DEFAULT).trim().toUpperCase() !== 'CURRENT_TIMESTAMP') unavailable();
    for (const name of ['NORMALIZED_QUERY', 'DISPLAY_QUERY']) {
      const col = byName.get(name);
      if (col?.DATA_TYPE !== 'VARCHAR2' || col.CHAR_USED !== 'C' || col.CHAR_LENGTH !== 100 ||
          col.NULLABLE !== 'N' || col.DATA_DEFAULT != null) unavailable();
    }
    const fk = await v2One(connection, `SELECT 1 AS ok FROM user_constraints f
      JOIN user_constraints r ON r.constraint_name = f.r_constraint_name AND f.r_owner = USER
      JOIN user_cons_columns c ON c.constraint_name = f.constraint_name AND c.position = 1
      JOIN user_cons_columns rc ON rc.constraint_name = r.constraint_name AND rc.position = 1
      WHERE f.table_name = :name AND f.constraint_type = 'R' AND f.status = 'ENABLED'
        AND f.validated = 'VALIDATED' AND f.delete_rule = 'CASCADE' AND r.table_name = 'N_USERS'
        AND c.column_name = 'USER_ID' AND rc.column_name = 'USER_ID'
        AND NOT EXISTS (SELECT 1 FROM user_cons_columns x WHERE x.constraint_name = f.constraint_name
          AND x.position > 1)`, { name: table });
    if (!fk) unavailable();
    const indexes = await v2Rows(connection, `SELECT i.index_name, i.uniqueness, c.column_position,
      c.column_name, c.descend FROM user_indexes i JOIN user_ind_columns c ON c.index_name = i.index_name
      WHERE i.table_name = :name AND i.status = 'VALID'
      AND i.index_name IN ('UK_SEARCH_HISTORY_TERM','IDX_SEARCH_HISTORY_RECENT') ORDER BY c.column_position`,
    { name: table });
    const unique = indexes.filter(r => r.INDEX_NAME === 'UK_SEARCH_HISTORY_TERM');
    const recent = indexes.filter(r => r.INDEX_NAME === 'IDX_SEARCH_HISTORY_RECENT');
    if (unique.length !== 2 || recent.length !== 2 || unique[0]?.UNIQUENESS !== 'UNIQUE' ||
        recent[0]?.UNIQUENESS !== 'NONUNIQUE' ||
        [unique[0], recent[0]].some(r => r?.COLUMN_NAME !== 'USER_ID' || r.DESCEND !== 'ASC') ||
        unique[1]?.COLUMN_NAME !== 'NORMALIZED_QUERY' || unique[1].DESCEND !== 'ASC' ||
        recent[1]?.DESCEND !== 'DESC') unavailable();
    if (recent[1].COLUMN_NAME !== 'UPDATED_AT') {
      if (!/^SYS_NC\d+\$$/.test(String(recent[1].COLUMN_NAME))) unavailable();
      const expr = await v2One(connection, `SELECT column_expression FROM user_ind_expressions
        WHERE index_name = 'IDX_SEARCH_HISTORY_RECENT' AND column_position = 2`);
      if (!['"UPDATED_AT"', 'SYS_OP_DESCEND("UPDATED_AT")'].includes(String(expr?.COLUMN_EXPRESSION).trim())) unavailable();
    }
  } catch { unavailable(); }
}

export async function recordHistory(connection: Connection, user: number, term: string, display: string) {
  const binds = { owner: user, term, display };
  // The term index arbitrates races across all three backends. Oracle can report
  // ORA-00001 on a concurrent MERGE insert even after waiting for the winner.
  const update = `UPDATE n_user_search_history SET display_query = :display,
    updated_at = SYS_EXTRACT_UTC(SYSTIMESTAMP) WHERE user_id = :owner AND normalized_query = :term`;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await v2Execute(connection, update, binds, false)) { await connection.commit(); return; }
      try {
        await v2Execute(connection, `INSERT INTO n_user_search_history
          (user_id, normalized_query, display_query, updated_at)
          VALUES (:owner, :term, :display, SYS_EXTRACT_UTC(SYSTIMESTAMP))`, binds, false);
      } catch (err) {
        if (typeof err === 'object' && err && 'errorNum' in err && err.errorNum === 1) continue;
        throw err;
      }
      await connection.commit();
      return;
    }
    unavailable();
  } catch {
    await connection.rollback().catch(() => {});
    unavailable();
  }
}

export async function listHistory(connection: Connection, owner: number, limit: number, after?: HistoryKey) {
  const key = "UTL_I18N.STRING_TO_RAW(normalized_query, 'AL32UTF8')";
  const time = "TO_TIMESTAMP(:stamp, '" + timestampFormat + "')";
  const where = after ? ` AND (updated_at < ${time} OR
    (updated_at = ${time} AND ${key} > UTL_I18N.STRING_TO_RAW(:last_term, 'AL32UTF8')))` : '';
  try {
    const rows = await v2Rows(connection, `SELECT display_query, normalized_query,
      TO_CHAR(updated_at, '${timestampFormat}') AS stamp FROM n_user_search_history
      WHERE user_id = :owner ${where} ORDER BY updated_at DESC, ${key} ASC FETCH FIRST :n ROWS ONLY`,
    { owner, n: limit + 1, ...(after && { stamp: after[0], last_term: after[1] }) });
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows[rows.length - 1];
    const next: HistoryKey | undefined = more && last ? [String(last.STAMP), String(last.NORMALIZED_QUERY)] : undefined;
    return { next, entries: rows.map(row => ({ query: String(row.DISPLAY_QUERY), updated_at: String(row.STAMP) })) };
  } catch { return unavailable(); }
}

export async function deleteHistory(connection: Connection, owner: number, selection: { term: string } | { clear: true }) {
  try {
    if ('term' in selection) return await v2Execute(connection,
      'DELETE FROM n_user_search_history WHERE user_id = :owner AND normalized_query = :term', { owner, term: selection.term });
    return await v2Execute(connection, 'DELETE FROM n_user_search_history WHERE user_id = :owner', { owner });
  } catch { return unavailable(); }
}
