import oracledb from 'oracledb';
import { kinds } from './protocol';
import type { Filter, Kind } from './protocol';
import type { Source } from './results';

const account = "u.is_active = 1 AND u.status = 'active'";
const related = `NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
    (b.user_id = :viewer AND b.target_user_id = u.user_id) OR
    (b.target_user_id = :viewer AND b.user_id = u.user_id))
  AND NOT EXISTS (SELECT 1 FROM n_user_mutes m WHERE m.user_id = :viewer
    AND m.target_user_id = u.user_id AND (m.expires_at IS NULL OR m.expires_at > CURRENT_TIMESTAMP))`;
const visiblePost = `p.is_deleted = 0 AND ${account} AND ${related}
  AND fn_can_view_post(:viewer, p.post_id) = 1`;
const tagName = "COMPOSE(DECOMPOSE(LTRIM(t.name, '#'), 'CANONICAL'))";
const publicTag = `EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_posts p ON p.post_id = pt.post_id
  JOIN n_users u ON u.user_id = p.author_id WHERE pt.tag_id = t.tag_id
  AND ${account} AND p.is_deleted = 0 AND p.visibility = 'public')`;

const queries: Record<Kind, { sql: string; id: string; fields: string[] }> = {
  posts: {
    sql: `SELECT TO_CHAR(p.post_id, 'TM9') AS id, p.content AS label,
      CASE WHEN p.visibility = 'public' THEN 1 ELSE 0 END AS anonymous
      FROM n_posts p JOIN n_users u ON u.user_id = p.author_id WHERE ${visiblePost}`,
    id: "TO_CHAR(p.post_id, 'TM9')", fields: []
  },
  users: {
    sql: `SELECT TO_CHAR(u.user_id, 'TM9') AS id, u.username AS label, u.display_name AS alt, 1 AS anonymous
      FROM v_user_profile_public u WHERE ${account} AND ${related}`,
    id: "TO_CHAR(u.user_id, 'TM9')", fields: ['u.username', 'u.display_name']
  },
  groups: {
    sql: `SELECT TO_CHAR(g.group_id, 'TM9') AS id, g.name AS label,
      CASE WHEN g.privacy = 'public' THEN 1 ELSE 0 END AS anonymous
      FROM n_groups g JOIN n_users u ON u.user_id = g.owner_id
      WHERE g.is_active = 1 AND g.is_deleted = 0 AND ${account} AND ${related}
      AND (g.privacy = 'public' OR (:viewer IS NOT NULL AND fn_can_view_group(:viewer, g.group_id) = 1))`,
    id: "TO_CHAR(g.group_id, 'TM9')", fields: ['g.name']
  },
  tags: {
    sql: `SELECT ${tagName} AS id, ${tagName} AS label,
      MAX(CASE WHEN ${publicTag} THEN 1 ELSE 0 END) AS anonymous
      FROM n_tags t WHERE EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_posts p ON p.post_id = pt.post_id
      JOIN n_users u ON u.user_id = p.author_id WHERE pt.tag_id = t.tag_id AND ${visiblePost})`,
    id: tagName, fields: ["LTRIM(t.name, '#')"]
  }
};

interface SourceRow { ID: string; LABEL: string | null; ALT?: string | null; ANONYMOUS: number }

export async function* visibleSources(connection: oracledb.Connection, viewer: number | null, filter: Filter,
  options: { term?: string; prefix?: boolean; ids?: string[] } = {}): AsyncGenerator<Source> {
  for (const kind of kinds) {
    if (filter !== 'all' && filter !== kind) continue;
    const query = queries[kind];
    let sql = query.sql;
    const binds: Record<string, string | number | null> = { viewer };
    if (options.ids) {
      if (!options.ids.length) continue;
      const names = options.ids.map((id, i) => {
        binds['id' + i] = id;
        return ':id' + i;
      });
      sql += ' AND ' + query.id + ' IN (' + names.join(',') + ')';
    }
    // Oracle text columns can be normalized before matching. A post is a CLOB:
    // process the full NFC body below without a VARCHAR2 cast or a 4K prefix.
    if (options.term && query.fields.length) {
      const literal = options.term.replace(/[\\%_]/g, char => '\\' + char);
      binds.pattern = (options.prefix ? '' : '%') + literal + '%';
      sql += ' AND (' + query.fields.map(field =>
        `TRANSLATE(COMPOSE(DECOMPOSE(${field}, 'CANONICAL')),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') LIKE :pattern ESCAPE '\\'`
      ).join(' OR ') + ')';
    }
    if (kind === 'tags') sql += ' GROUP BY ' + tagName;
    const { resultSet } = await connection.execute<SourceRow>(sql, binds, {
      resultSet: true, fetchArraySize: 32, outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: meta => meta.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
    });
    if (!resultSet) throw new Error('Search result set unavailable');
    try {
      for (;;) {
        const batch = await resultSet.getRows(32);
        for (const row of batch) {
          const labels = [row.LABEL, row.ALT].filter((t): t is string => Boolean(t)).map(t => t.normalize('NFC'));
          if (labels.length) yield { kind, id: row.ID, labels, anonymous: row.ANONYMOUS === 1 };
        }
        if (batch.length < 32) break;
      }
    } finally { await resultSet.close(); }
  }
}
