// 全局搜索 Oracle 流式可见数据源生成器。
// 职责：面向当前查看者（支持匿名与登录态）按分类流式查询可见的帖子、用户、群组与标签，
// 统一执行账号活跃性、双向拉黑、未过期屏蔽及数据库可见性函数校验，并标记每条记录是否对匿名用户公开（`anonymous`）。

import oracledb from 'oracledb';
import { kinds } from './protocol';
import type { Filter, Kind } from './protocol';
import type { Source } from './results';

/** 账号有效前置条件：已激活且状态为 active。 */
const account = "u.is_active = 1 AND u.status = 'active'";
/** 关系隔离条件：排除当前查看者与目标用户间的双向拉黑记录及未过期的屏蔽（mute）记录。 */
const related = `NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
    (b.user_id = :viewer AND b.target_user_id = u.user_id) OR
    (b.target_user_id = :viewer AND b.user_id = u.user_id))
  AND NOT EXISTS (SELECT 1 FROM n_user_mutes m WHERE m.user_id = :viewer
    AND m.target_user_id = u.user_id AND (m.expires_at IS NULL OR m.expires_at > CURRENT_TIMESTAMP))`;
/** 帖子可见性条件：未删除、作者账号正常、无拉黑/屏蔽，且通过数据库函数 `fn_can_view_post`。 */
const visiblePost = `p.is_deleted = 0 AND ${account} AND ${related}
  AND fn_can_view_post(:viewer, p.post_id) = 1`;
/** 标签规范名表达式：去除前导 `#` 并在 Oracle 侧做 Unicode 规范 NFC 合成（COMPOSE/DECOMPOSE）。 */
const tagName = "COMPOSE(DECOMPOSE(LTRIM(t.name, '#') CANONICAL))";
/** 判断标签是否关联了至少一条正常用户的公开未删除帖子，用于决定该标签的匿名可见标记。 */
const publicTag = `EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_posts p ON p.post_id = pt.post_id
  JOIN n_users u ON u.user_id = p.author_id WHERE pt.tag_id = t.tag_id
  AND ${account} AND p.is_deleted = 0 AND p.visibility = 'public')`;

/**
 * 四类搜索资源的基准查询模板。
 * 注意 `posts.fields` 刻意为空，因为帖子正文为 CLOB，避免在 SQL 侧做 VARCHAR2 隐式截断，统一交由流式读出后在 JS 侧匹配。
 */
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

/** Oracle 结果集行结构（`ALT` 仅用户查询用于携带 `display_name`）。 */
interface SourceRow { ID: string; LABEL: string | null; ALT?: string | null; ANONYMOUS: number }

/**
 * 按 `kinds` 顺序流式产出当前查看者可见的搜索候选源。
 * 支持按 `ids` 精确回查（供热搜二次可见性校验）及对非 CLOB 字段下推 NFC+ASCII 小写 `LIKE` 预过滤；
 * 以 32 行为批次通过 Oracle `ResultSet` 游标读取并在 `finally` 中确保关闭游标释放资源。
 */
export async function* visibleSources(connection: oracledb.Connection, viewer: number | null, filter: Filter,
  options: { term?: string; prefix?: boolean; ids?: string[] } = {}): AsyncGenerator<Source> {
  for (const kind of kinds) {
    if (filter !== 'all' && filter !== kind) continue;
    const query = queries[kind];
    let sql = query.sql;
    const binds: Record<string, string | number | null> = { viewer };
    // 按指定 ID 集合精确过滤（主要用于热搜榜实时复核资源是否仍公开可见）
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
    // 对 VARCHAR2 字段下推转义后的 LIKE 预过滤（前缀联想省略前导 `%`），降低回传行数
    if (options.term && query.fields.length) {
      const literal = options.term.replace(/[\\%_]/g, char => '\\' + char);
      binds.pattern = (options.prefix ? '' : '%') + literal + '%';
      sql += ' AND (' + query.fields.map(field =>
        `TRANSLATE(COMPOSE(DECOMPOSE(${field} CANONICAL)),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') LIKE :pattern ESCAPE '\\'`
      ).join(' OR ') + ')';
    }
    // 同名标签在规范化后需按规范名聚合，避免不同大小写或带 `#` 变体产生重复记录
    if (kind === 'tags') sql += ' GROUP BY ' + tagName;
    const { resultSet } = await connection.execute<SourceRow>(sql, binds, {
      resultSet: true, fetchArraySize: 32, outFormat: oracledb.OUT_FORMAT_OBJECT,
      // 将帖子 CLOB 列直接按字符串流式读取，避免手动管理 LOB 句柄
      fetchTypeHandler: meta => meta.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
    });
    if (!resultSet) throw new Error('Search result set unavailable');
    try {
      for (;;) {
        const batch = await resultSet.getRows(32);
        for (const row of batch) {
          // 合并主/副标签并统一转 NFC，确保与输入搜索词的规范化形式完全对齐
          const labels = [row.LABEL, row.ALT].filter((t): t is string => Boolean(t)).map(t => t.normalize('NFC'));
          if (labels.length) yield { kind, id: row.ID, labels, anonymous: row.ANONYMOUS === 1 };
        }
        if (batch.length < 32) break;
      }
    } finally { await resultSet.close(); }
  }
}
