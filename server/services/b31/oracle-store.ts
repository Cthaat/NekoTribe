import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import oracledb from 'oracledb';
import { exportFailure } from '../../../shared/utils/export-failure';
import { requireFeatureSchema } from '~/server/database/readiness';
import {
  v2Boolean,
  v2DateString,
  v2Execute,
  v2Number,
  v2Ok,
  v2One,
  v2Rows,
  v2String,
  v2WithConnection
} from '~/server/utils/v2';
import { b31Conflict, b31Gone, b31NotFound, b31Throw, b31Unprocessable } from './errors';
import {
  MAX_LISTS_PER_USER,
  MAX_MEMBERS_PER_LIST,
  type UserListRecord
} from './user-lists';
import {
  MAX_POST_CONTENT_CHARS,
  MAX_THREAD_POSTS,
  type ThreadPostRecord
} from './post-threads';
import {
  defaultNotificationPreferences,
  isValidIanaTimeZone,
  parseHhMmMinutes,
  type NotificationPreferences
} from './notification-preferences';
import {
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  normalizeUserAgent,
  publicPushTarget,
  validatePushTarget,
  type PushSubscriptionInput,
  type PushSubscriptionRecord
} from './push-subscriptions';
import {
  buildAccountExportPayload,
  EXPORT_TTL_SECONDS,
  type AccountExportDataInput,
  type ExportFormat,
  type ExportJobRecord
} from './async-exports';

const CLOB_STRING_FETCH = {
  outFormat: oracledb.OUT_FORMAT_OBJECT,
  fetchTypeHandler: (metadata: oracledb.Metadata<unknown>) =>
    metadata.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
};

// These columns are Oracle TIMESTAMPs without a time zone. Store and read
// UTC explicitly, including when another API process owns the next request.
const EXPORT_UTC_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"';
const EXPORT_EXPIRED = "(status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP))";
const EXPORT_COLUMNS = `job_id, user_id, export_format, status, content_type, artifact_bytes,
    last_error_code, TO_CHAR(failed_at, '${EXPORT_UTC_FORMAT}') AS failed_at,
    TO_CHAR(created_at, '${EXPORT_UTC_FORMAT}') AS created_at,
    TO_CHAR(expires_at, '${EXPORT_UTC_FORMAT}') AS expires_at,
    CASE WHEN ${EXPORT_EXPIRED} THEN 1 ELSE 0 END AS is_expired`;

export const B31_ORACLE_SQL = {
  ownedLists: `SELECT l.list_id, l.owner_id, l.name, l.description, l.visibility, l.created_at, l.updated_at,
    (SELECT COUNT(*) FROM n_user_list_members m WHERE m.list_id = l.list_id) AS member_count
    FROM n_user_lists l
    WHERE l.owner_id = :owner_id
    ORDER BY l.list_id ASC`,
  getList: `SELECT l.list_id, l.owner_id, l.name, l.description, l.visibility, l.created_at, l.updated_at,
    (SELECT COUNT(*) FROM n_user_list_members m WHERE m.list_id = l.list_id) AS member_count
    FROM n_user_lists l
    WHERE l.list_id = :list_id`,
  isBlockedPair: `SELECT 1 AS blocked FROM n_user_blocks
    WHERE (user_id = :a AND target_user_id = :b) OR (user_id = :b AND target_user_id = :a)`,
  visibleThread: `SELECT p.post_id, p.author_id, p.thread_id, p.thread_position, p.content,
       p.visibility, p.created_at
FROM n_post_threads a
JOIN n_post_threads p ON p.thread_id = a.thread_id AND p.author_id = a.author_id
JOIN n_users u ON u.user_id = p.author_id
WHERE a.post_id = :post_id AND a.is_deleted = 0 AND p.is_deleted = 0
    AND u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
         OR (b.user_id = u.user_id AND b.target_user_id = :viewer_id)
    )
    AND (p.visibility = 'public' OR p.author_id = :viewer_id OR
        (p.visibility = 'followers' AND EXISTS (
          SELECT 1 FROM n_user_follows f WHERE f.follower_id = :viewer_id
            AND f.following_id = p.author_id AND f.status = 'active'
        )))
ORDER BY p.thread_position ASC`,
  listTimeline: `WITH candidates AS (
  SELECT p.post_id, p.author_id, p.thread_id, p.thread_position, p.visibility,
         p.created_at, 'thread' AS post_source, '1' AS source_rank
  FROM n_post_threads p
  JOIN n_user_list_members m ON m.member_user_id = p.author_id AND m.list_id = :list_id
  WHERE p.is_deleted = 0 AND (p.visibility = 'public' OR p.author_id = :viewer_id OR
        (p.visibility = 'followers' AND EXISTS (
          SELECT 1 FROM n_user_follows f WHERE f.follower_id = :viewer_id
            AND f.following_id = p.author_id AND f.status = 'active'
        )))
  UNION ALL
  SELECT np.post_id, np.author_id, np.post_id, 1, np.visibility,
         np.created_at, 'post', '0'
  FROM n_posts np
  JOIN n_user_list_members m ON m.member_user_id = np.author_id AND m.list_id = :list_id
  WHERE np.is_deleted = 0 AND fn_can_view_post(:viewer_id, np.post_id) = 1
    AND (np.visibility IN ('public','private','followers')
         OR (:paged = 1 AND np.visibility = 'mentioned'))
), eligible_entries AS (
  SELECT c.*, TO_CHAR(CAST(c.created_at AS TIMESTAMP(9)), 'YYYYMMDDHH24MISSFF9')
         || c.source_rank || TO_CHAR(c.post_id, 'FM0000000000000000000') AS sort_key
  FROM candidates c
  JOIN n_users u ON u.user_id = c.author_id
  JOIN n_user_lists l ON l.list_id = :list_id
  WHERE (l.visibility = 'public' OR l.owner_id = :viewer_id)
    AND u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
         OR (b.user_id = u.user_id AND b.target_user_id = :viewer_id)
    )
), page_rows AS (
  SELECT * FROM eligible_entries WHERE sort_key < :before_key
  ORDER BY sort_key DESC FETCH FIRST 51 ROWS ONLY
)
SELECT x.post_id, x.author_id, x.thread_id, x.thread_position,
       NVL(t.content, n.content) AS content, x.visibility, x.created_at, x.post_source, x.sort_key
FROM page_rows x
LEFT JOIN n_post_threads t ON x.post_source = 'thread' AND t.post_id = x.post_id
LEFT JOIN n_posts n ON x.post_source = 'post' AND n.post_id = x.post_id
ORDER BY x.sort_key DESC`,
  getThreadByAnchor: `SELECT post_id, author_id, thread_id, thread_position, content, visibility, is_deleted, created_at
    FROM n_post_threads
    WHERE thread_id = :thread_id AND is_deleted = 0
    ORDER BY thread_position ASC`,
  getNotifPrefs: `SELECT user_id, mentions, replies, likes, follows, direct_messages, group_events,
    push_enabled, quiet_hours_enabled, quiet_start, quiet_end, timezone, updated_at
    FROM n_user_notif_prefs WHERE user_id = :user_id`,
  listPushSubs: `SELECT subscription_id, user_id, platform, endpoint, user_agent, created_at, updated_at
    FROM n_push_subscriptions WHERE user_id = :user_id ORDER BY created_at ASC`,
  getExportStatus: `SELECT ${EXPORT_COLUMNS}
    FROM n_account_export_jobs WHERE job_id = :job_id AND user_id = :user_id`,
  getExportJob: `SELECT ${EXPORT_COLUMNS}, payload_base64
    FROM n_account_export_jobs WHERE job_id = :job_id AND user_id = :user_id`
} as const;

function isBusinessHttpError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) return true;
  const code = (error as { data?: { code?: unknown } }).data?.code;
  return typeof code === 'number' && code >= 40000 && code < 50000;
}

async function withB31Oracle<T>(
  event: H3Event,
  oracleFn: (connection: oracledb.Connection) => Promise<T>
): Promise<T> {
  try {
    const response = await v2WithConnection(event, async connection => {
      await requireFeatureSchema(connection, 'b31-persistence');
      return v2Ok(await oracleFn(connection));
    });
    return response.data as T;
  } catch (error) {
    if (isBusinessHttpError(error)) throw error;
    return b31Throw(503, '持久化服务暂不可用，请稍后重试');
  }
}

export function mapUserListRow(row: Record<string, unknown>): UserListRecord {
  return {
    id: v2Number(row.LIST_ID),
    ownerId: v2Number(row.OWNER_ID),
    name: v2String(row.NAME),
    description: row.DESCRIPTION === null || row.DESCRIPTION === undefined ? '' : v2String(row.DESCRIPTION),
    visibility: v2String(row.VISIBILITY) === 'public' ? 'public' : 'private',
    memberCount: v2Number(row.MEMBER_COUNT),
    createdAt: v2DateString(row.CREATED_AT) || new Date(0).toISOString(),
    updatedAt: v2DateString(row.UPDATED_AT) || new Date(0).toISOString()
  };
}

export function mapThreadPostRow(row: Record<string, unknown>): ThreadPostRecord {
  const visRaw = v2String(row.VISIBILITY);
  const visibility: ThreadPostRecord['visibility'] =
    visRaw === 'followers' || visRaw === 'private' ? visRaw : 'public';
  return {
    id: v2Number(row.POST_ID),
    authorId: v2Number(row.AUTHOR_ID),
    threadId: v2Number(row.THREAD_ID),
    threadPosition: v2Number(row.THREAD_POSITION),
    content: v2String(row.CONTENT),
    visibility,
    deleted: v2Boolean(row.IS_DELETED),
    createdAt: v2DateString(row.CREATED_AT) || new Date(0).toISOString()
  };
}

export function mapNotificationPrefsRow(row: Record<string, unknown>): NotificationPreferences {
  return {
    userId: v2Number(row.USER_ID),
    mentions: v2Boolean(row.MENTIONS),
    replies: v2Boolean(row.REPLIES),
    likes: v2Boolean(row.LIKES),
    follows: v2Boolean(row.FOLLOWS),
    directMessages: v2Boolean(row.DIRECT_MESSAGES),
    groupEvents: v2Boolean(row.GROUP_EVENTS),
    pushEnabled: v2Boolean(row.PUSH_ENABLED),
    quietHoursEnabled: v2Boolean(row.QUIET_HOURS_ENABLED),
    quietStart: v2String(row.QUIET_START) || '22:00',
    quietEnd: v2String(row.QUIET_END) || '07:00',
    timezone: v2String(row.TIMEZONE) || 'UTC',
    updatedAt: v2DateString(row.UPDATED_AT) || new Date(0).toISOString()
  };
}

export function mapPushSubscriptionRow(row: Record<string, unknown>): PushSubscriptionRecord {
  const platform = row.PLATFORM ?? 'web_push';
  if (platform !== 'web_push' && platform !== 'fcm' && platform !== 'apns') b31Throw(503, '推送订阅暂不可用');
  return {
    id: v2String(row.SUBSCRIPTION_ID),
    userId: v2Number(row.USER_ID),
    ...publicPushTarget(platform, v2String(row.ENDPOINT)),
    userAgent: platform === 'web_push' && row.USER_AGENT != null ? v2String(row.USER_AGENT) : '',
    createdAt: v2DateString(row.CREATED_AT) || new Date(0).toISOString(),
    updatedAt: v2DateString(row.UPDATED_AT) || new Date(0).toISOString()
  };
}

export function mapExportJobRow(row: Record<string, unknown>): ExportJobRecord {
  const fmtRaw = v2String(row.EXPORT_FORMAT);
  const format: ExportFormat = fmtRaw === 'markdown' || fmtRaw === 'zip' ? fmtRaw : 'json';
  const statusRaw = v2String(row.STATUS);
  const status: ExportJobRecord['status'] =
    statusRaw === 'pending' || statusRaw === 'running' || statusRaw === 'ready' || statusRaw === 'expired' || statusRaw === 'failed'
      ? statusRaw
      : 'expired';
  const rawBytes = row.ARTIFACT_BYTES;
  return {
    id: v2String(row.JOB_ID),
    userId: v2Number(row.USER_ID),
    format,
    status,
    createdAt: v2DateString(row.CREATED_AT) || new Date(0).toISOString(),
    expiresAt: v2DateString(row.EXPIRES_AT) || new Date(0).toISOString(),
    artifactBytes: status !== 'ready' || rawBytes === null || rawBytes === undefined ? null : v2Number(rawBytes),
    ...exportFailure(status, row.LAST_ERROR_CODE, row.FAILED_AT)
  };
}

function validateListName(raw: unknown): string {
  if (typeof raw !== 'string') b31Unprocessable('列表名称必填');
  const trimmed = raw.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 64) b31Unprocessable('列表名称长度须为 1-64 字符');
  return trimmed;
}

function validateListDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') b31Unprocessable('列表简介格式错误');
  const trimmed = raw.trim();
  if (Array.from(trimmed).length > 256) b31Unprocessable('列表简介最多 256 字符');
  return trimmed;
}

function validateListVisibility(raw: unknown): 'public' | 'private' {
  if (raw === undefined) return 'private';
  if (raw === 'public' || raw === 'private') return raw;
  b31Unprocessable('visibility 仅支持 public 或 private');
}

export async function b31ListOwnedLists(event: H3Event, ownerId: number): Promise<UserListRecord[]> {
  return withB31Oracle(
    event,
    async connection => {
      const rows = await v2Rows(connection, B31_ORACLE_SQL.ownedLists, { owner_id: ownerId });
      return rows.map(mapUserListRow);
    }
  );
}

export async function b31CreateList(
  event: H3Event,
  ownerId: number,
  input: Record<string, unknown>
): Promise<UserListRecord> {
  const name = validateListName(input.name);
  const description = validateListDescription(input.description);
  const visibility = validateListVisibility(input.visibility);

  return withB31Oracle(
    event,
    async connection => {
      try {
        const countRow = await v2One(
          connection,
          'SELECT COUNT(*) AS cnt FROM n_user_lists WHERE owner_id = :owner_id',
          { owner_id: ownerId }
        );
        if (v2Number(countRow?.CNT) >= MAX_LISTS_PER_USER) {
          b31Unprocessable(`单个用户最多创建 ${MAX_LISTS_PER_USER} 个列表`);
        }
        const seqRow = await v2One(connection, 'SELECT seq_user_lists.NEXTVAL AS list_id FROM dual');
        const listId = v2Number(seqRow?.LIST_ID);
        await v2Execute(
          connection,
          `INSERT INTO n_user_lists (list_id, owner_id, name, description, visibility)
           VALUES (:list_id, :owner_id, :name, :description, :visibility)`,
          { list_id: listId, owner_id: ownerId, name, description: description || null, visibility },
          false
        );
        const created = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
        if (!created) b31NotFound('列表不存在');
        const mapped = mapUserListRow(created);
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31GetList(event: H3Event, listId: number, viewerId: number): Promise<UserListRecord> {
  return withB31Oracle(
    event,
    async connection => {
      const row = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
      if (!row) b31NotFound('列表不存在');
      const mapped = mapUserListRow(row);
      if (mapped.visibility === 'private' && mapped.ownerId !== viewerId) {
        b31NotFound('列表不存在');
      }
      return mapped;
    }
  );
}

export async function b31PatchList(
  event: H3Event,
  listId: number,
  actorId: number,
  input: Record<string, unknown>
): Promise<UserListRecord> {
  const sets: string[] = [];
  const binds: Record<string, string | number | null> = { list_id: listId, owner_id: actorId };
  if ('name' in input) {
    sets.push('name = :name');
    binds.name = validateListName(input.name);
  }
  if ('description' in input) {
    sets.push('description = :description');
    const desc = validateListDescription(input.description);
    binds.description = desc || null;
  }
  if ('visibility' in input) {
    sets.push('visibility = :visibility');
    binds.visibility = validateListVisibility(input.visibility);
  }

  return withB31Oracle(
    event,
    async connection => {
      try {
        const existing = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
        if (!existing || v2Number(existing.OWNER_ID) !== actorId) b31NotFound('列表不存在');
        if (sets.length > 0) {
          await v2Execute(
            connection,
            `UPDATE n_user_lists SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
             WHERE list_id = :list_id AND owner_id = :owner_id`,
            binds,
            false
          );
        }
        const updated = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
        if (!updated) b31NotFound('列表不存在');
        const mapped = mapUserListRow(updated);
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31DeleteList(
  event: H3Event,
  listId: number,
  actorId: number
): Promise<{ deleted: true; id: number }> {
  return withB31Oracle(
    event,
    async connection => {
      try {
        const existing = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
        if (!existing || v2Number(existing.OWNER_ID) !== actorId) b31NotFound('列表不存在');
        await v2Execute(
          connection,
          'DELETE FROM n_user_lists WHERE list_id = :list_id AND owner_id = :owner_id',
          { list_id: listId, owner_id: actorId },
          false
        );
        await connection.commit();
        return { deleted: true as const, id: listId };
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31AddListMember(
  event: H3Event,
  listId: number,
  actorId: number,
  targetUserId: number
): Promise<UserListRecord> {
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) b31Unprocessable('成员 ID 无效');

  return withB31Oracle(
    event,
    async connection => {
      try {
        const existing = await v2One(connection, 'SELECT owner_id FROM n_user_lists WHERE list_id = :list_id FOR UPDATE', { list_id: listId });
        if (!existing || v2Number(existing.OWNER_ID) !== actorId) b31NotFound('列表不存在');

        const member = await v2One(connection, 'SELECT user_id FROM n_users WHERE user_id = :member_user_id AND is_active = 1 AND status = \'active\'', { member_user_id: targetUserId });
        if (!member) b31Unprocessable('无法加入该成员');
        const blocked = await v2One(connection, B31_ORACLE_SQL.isBlockedPair, { a: actorId, b: targetUserId });
        if (blocked) b31Unprocessable('无法加入该成员');

        const present = await v2One(
          connection,
          'SELECT 1 AS present FROM n_user_list_members WHERE list_id = :list_id AND member_user_id = :member_user_id',
          { list_id: listId, member_user_id: targetUserId }
        );
        if (!present) {
          const countRow = await v2One(
            connection,
            'SELECT COUNT(*) AS cnt FROM n_user_list_members WHERE list_id = :list_id',
            { list_id: listId }
          );
          if (v2Number(countRow?.CNT) >= MAX_MEMBERS_PER_LIST) {
            b31Unprocessable(`单个列表最多包含 ${MAX_MEMBERS_PER_LIST} 名成员`);
          }
          await v2Execute(
            connection,
            `INSERT INTO n_user_list_members (list_id, member_user_id)
             VALUES (:list_id, :member_user_id)`,
            { list_id: listId, member_user_id: targetUserId },
            false
          );
        }
        const updated = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
        if (!updated) b31NotFound('列表不存在');
        const mapped = mapUserListRow(updated);
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31RemoveListMember(
  event: H3Event,
  listId: number,
  actorId: number,
  targetUserId: number
): Promise<UserListRecord> {
  return withB31Oracle(
    event,
    async connection => {
      try {
        const existing = await v2One(connection, 'SELECT owner_id FROM n_user_lists WHERE list_id = :list_id FOR UPDATE', { list_id: listId });
        if (!existing || v2Number(existing.OWNER_ID) !== actorId) b31NotFound('列表不存在');
        await v2Execute(
          connection,
          'DELETE FROM n_user_list_members WHERE list_id = :list_id AND member_user_id = :member_user_id',
          { list_id: listId, member_user_id: targetUserId },
          false
        );
        const updated = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
        if (!updated) b31NotFound('列表不存在');
        const mapped = mapUserListRow(updated);
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

const timelineKey = /^[0-9]{23}[01][0-9]{19}$/;

export function parseTimelineQuery(listId: number, query: Record<string, unknown>) {
  const paged = query.pageMode === 'cursor';
  if (query.pageMode !== undefined && !paged) b31Unprocessable('无效的列表分页参数');
  if (query.cursor === undefined) return { paged, before: '9'.repeat(43) };
  const prefix = `v1.${listId}.`;
  if (!paged || typeof query.cursor !== 'string' || !query.cursor.startsWith(prefix)) {
    b31Unprocessable('无效的列表分页参数');
  }
  const before = query.cursor.slice(prefix.length);
  if (!timelineKey.test(before)) b31Unprocessable('无效的列表分页参数');
  return { paged, before };
}

export async function b31ListTimeline(
  event: H3Event,
  listId: number,
  viewerId: number,
  query: Record<string, unknown> = {}
) {
  const { paged, before } = parseTimelineQuery(listId, query);
  return withB31Oracle(
    event,
    async connection => {
      const existing = await v2One(connection, B31_ORACLE_SQL.getList, { list_id: listId });
      if (!existing) b31NotFound('列表不存在');
      const list = mapUserListRow(existing);
      if (list.visibility === 'private' && list.ownerId !== viewerId) b31NotFound('列表不存在');
      const { rows = [] } = await connection.execute<Record<string, unknown>>(
        B31_ORACLE_SQL.listTimeline,
        { list_id: listId, viewer_id: viewerId, paged: paged ? 1 : 0, before_key: before },
        CLOB_STRING_FETCH
      );
      const items = rows.slice(0, 50).map(row => {
        const source = row.POST_SOURCE;
        if ((source !== 'post' && source !== 'thread') || !timelineKey.test(v2String(row.SORT_KEY))) {
          b31Throw(503, '无效的列表记录');
        }
        const post = mapThreadPostRow(row);
        const visibility = row.VISIBILITY === 'mentioned' ? 'mentioned' : post.visibility;
        return { ...post, source, visibility };
      });
      if (!paged) return items;
      const nextCursor = rows.length > 50 ? `v1.${listId}.${v2String(rows[49]?.SORT_KEY)}` : null;
      return { items, nextCursor };
    }
  );
}

export async function b31CreatePostThread(
  event: H3Event,
  authorId: number,
  items: unknown,
  visibility: ThreadPostRecord['visibility'] = 'public'
): Promise<{ threadId: number; posts: ThreadPostRecord[] }> {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_THREAD_POSTS) {
    b31Unprocessable(`帖子串联长度必须在 1 到 ${MAX_THREAD_POSTS} 条之间`);
  }
  const normalized: string[] = items.map((entry, idx) => {
    const content =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).content === 'string'
          ? ((entry as Record<string, unknown>).content as string)
          : '';
    if (!content.trim() || Array.from(content).length > MAX_POST_CONTENT_CHARS) {
      b31Unprocessable(`串联第 ${idx + 1} 条内容为空或超出限制`);
    }
    return content;
  });

  return withB31Oracle(
    event,
    async connection => {
      try {
        const threadSeq = await v2One(connection, 'SELECT seq_post_threads_group.NEXTVAL AS thread_id FROM dual');
        const threadId = v2Number(threadSeq?.THREAD_ID);
        for (let idx = 0; idx < normalized.length; idx++) {
          const postSeq = await v2One(connection, 'SELECT seq_post_threads_post.NEXTVAL AS post_id FROM dual');
          const postId = v2Number(postSeq?.POST_ID);
          await v2Execute(
            connection,
            `INSERT INTO n_post_threads (post_id, thread_id, thread_position, author_id, content, visibility, is_deleted)
             VALUES (:post_id, :thread_id, :thread_position, :author_id, :content, :visibility, 0)`,
            {
              post_id: postId,
              thread_id: threadId,
              thread_position: idx + 1,
              author_id: authorId,
              content: normalized[idx]!,
              visibility
            },
            false
          );
        }
        const { rows } = await connection.execute<Record<string, unknown>>(
          B31_ORACLE_SQL.getThreadByAnchor,
          { thread_id: threadId },
          CLOB_STRING_FETCH
        );
        const created = (rows ?? []).map(mapThreadPostRow);
        await connection.commit();
        return { threadId, posts: created };
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31GetPostThread(
  event: H3Event,
  postId: number,
  viewerId: number
): Promise<{ threadId: number; posts: ThreadPostRecord[] }> {
  return withB31Oracle(
    event,
    async connection => {
      const { rows } = await connection.execute<Record<string, unknown>>(
        B31_ORACLE_SQL.visibleThread,
        { post_id: postId, viewer_id: viewerId },
        CLOB_STRING_FETCH
      );
      const posts = (rows ?? []).map(mapThreadPostRow);
      const anchor = posts.find(post => post.id === postId);
      if (!anchor) b31NotFound('帖子串联不存在或不可见');
      return { threadId: anchor.threadId, posts };
    }
  );
}

export async function b31GetNotificationPreferences(
  event: H3Event,
  userId: number
): Promise<NotificationPreferences> {
  return withB31Oracle(
    event,
    async connection => {
      const row = await v2One(connection, B31_ORACLE_SQL.getNotifPrefs, { user_id: userId });
      if (!row) return defaultNotificationPreferences(userId, new Date(0));
      return mapNotificationPrefsRow(row);
    }
  );
}

const NOTIF_BOOL_COLUMN_MAP: Array<[keyof NotificationPreferences, string]> = [
  ['mentions', 'mentions'],
  ['replies', 'replies'],
  ['likes', 'likes'],
  ['follows', 'follows'],
  ['directMessages', 'direct_messages'],
  ['groupEvents', 'group_events'],
  ['pushEnabled', 'push_enabled'],
  ['quietHoursEnabled', 'quiet_hours_enabled']
];

export async function b31PatchNotificationPreferences(
  event: H3Event,
  userId: number,
  input: Record<string, unknown>
): Promise<NotificationPreferences> {
  const sets: string[] = [];
  const binds: Record<string, string | number> = { user_id: userId };
  for (const [key, col] of NOTIF_BOOL_COLUMN_MAP) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') b31Unprocessable(`${key} 必须为布尔值`);
      sets.push(`${col} = :${col}`);
      binds[col] = input[key] ? 1 : 0;
    }
  }
  if ('quietStart' in input) {
    parseHhMmMinutes(input.quietStart);
    sets.push('quiet_start = :quiet_start');
    binds.quiet_start = input.quietStart as string;
  }
  if ('quietEnd' in input) {
    parseHhMmMinutes(input.quietEnd);
    sets.push('quiet_end = :quiet_end');
    binds.quiet_end = input.quietEnd as string;
  }
  if ('timezone' in input) {
    if (!isValidIanaTimeZone(input.timezone)) b31Unprocessable('timezone 必须为合法 IANA 时区标识');
    sets.push('timezone = :timezone');
    binds.timezone = input.timezone;
  }

  return withB31Oracle(
    event,
    async connection => {
      try {
        await v2Execute(
          connection,
          `MERGE INTO n_user_notif_prefs p
           USING (SELECT :user_id AS user_id FROM dual) src
           ON (p.user_id = src.user_id)
           WHEN NOT MATCHED THEN INSERT (user_id) VALUES (src.user_id)`,
          { user_id: userId },
          false
        );
        if (sets.length > 0) {
          await v2Execute(
            connection,
            `UPDATE n_user_notif_prefs SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
             WHERE user_id = :user_id`,
            binds,
            false
          );
        }
        const row = await v2One(connection, B31_ORACLE_SQL.getNotifPrefs, { user_id: userId });
        const mapped = row ? mapNotificationPrefsRow(row) : defaultNotificationPreferences(userId);
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31ListPushSubscriptions(
  event: H3Event,
  userId: number
): Promise<PushSubscriptionRecord[]> {
  return withB31Oracle(
    event,
    async connection => {
      const rows = await v2Rows(connection, B31_ORACLE_SQL.listPushSubs, { user_id: userId });
      return rows.map(mapPushSubscriptionRow);
    }
  );
}

// Serialize even the first registration, when no subscription row exists yet.
// All writers take the account lock before touching any of its devices.
async function lockPushOwner(connection: oracledb.Connection, userId: number): Promise<void> {
  const row = await v2One(connection,
    'SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE WAIT 5',
    { user_id: userId }
  );
  if (!row) b31Throw(503, '推送订阅暂不可用');
}

export async function b31UpsertPushSubscription(
  event: H3Event,
  userId: number,
  input: PushSubscriptionInput
): Promise<PushSubscriptionRecord> {
  const target = validatePushTarget(input);
  const userAgent = target.platform === 'web_push' ? normalizeUserAgent(input.userAgent) : '';

  return withB31Oracle(
    event,
    async connection => {
      try {
        await lockPushOwner(connection, userId);
        await requireFeatureSchema(connection, 'push-delivery');
        const web = target.platform === 'web_push';
        const existing = await v2One(connection,
          `SELECT subscription_id FROM n_push_subscriptions WHERE user_id = :user_id AND platform = :platform
           AND ${web ? 'endpoint = :endpoint' : 'device_token = :device_token'} FOR UPDATE`,
          { user_id: userId, platform: target.platform,
            ...(web ? { endpoint: target.endpoint } : { device_token: target.deviceToken }) });
        let subId: string;
        if (existing) {
          subId = v2String(existing.SUBSCRIPTION_ID);
          const changed = await v2Execute(
            connection,
            `UPDATE n_push_subscriptions
             SET p256dh = :p256dh, auth_secret = :auth_secret,
                 user_agent = CASE WHEN :user_agent IS NOT NULL THEN :user_agent ELSE user_agent END,
                 updated_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)
             WHERE subscription_id = :subscription_id AND user_id = :user_id`,
            {
              user_id: userId,
              p256dh: target.p256dh,
              auth_secret: target.auth,
              user_agent: userAgent || null,
              subscription_id: subId
            },
            false
          );
          if (changed !== 1) b31Throw(503, '推送订阅暂不可用');
        } else {
          const countRow = await v2One(
            connection,
            'SELECT COUNT(*) AS cnt FROM n_push_subscriptions WHERE user_id = :user_id',
            { user_id: userId }
          );
          if (typeof countRow?.CNT !== 'number' || !Number.isSafeInteger(countRow.CNT) || countRow.CNT < 0) {
            b31Throw(503, '推送订阅暂不可用');
          }
          if (countRow.CNT >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
            b31Unprocessable(`单个用户最多绑定 ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} 个 Push 订阅`);
          }
          subId = randomUUID().replaceAll('-', '');
          const inserted = await v2Execute(
            connection,
            `INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, ${web ? 'uq_push_endpoint' : 'uq_push_device_token'}) */
             INTO n_push_subscriptions (subscription_id, user_id, platform, endpoint, device_token, p256dh, auth_secret,
               user_agent, created_at, updated_at)
             VALUES (:subscription_id, :user_id, :platform, :endpoint, :device_token, :p256dh, :auth_secret,
               :user_agent, SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP))`,
            {
              subscription_id: subId,
              user_id: userId,
              platform: target.platform,
              endpoint: target.endpoint ?? 'native:' + subId,
              device_token: target.deviceToken,
              p256dh: target.p256dh,
              auth_secret: target.auth,
              user_agent: userAgent || null
            },
            false
          );
          if (inserted === 0) b31Unprocessable('请先解除原订阅，再重新登记');
          if (inserted !== 1) b31Throw(503, '推送订阅暂不可用');
        }
        const saved = await v2One(
          connection,
          `SELECT subscription_id, user_id, platform, endpoint, user_agent, created_at, updated_at
           FROM n_push_subscriptions WHERE subscription_id = :subscription_id AND user_id = :user_id`,
          { subscription_id: subId, user_id: userId }
        );
        if (!saved) b31NotFound('Push 订阅不存在');
        const mapped = mapPushSubscriptionRow(saved);
        if (mapped.userId !== userId || mapped.id !== subId || mapped.platform !== target.platform) {
          b31Throw(503, '推送订阅暂不可用');
        }
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31DeletePushSubscription(
  event: H3Event,
  userId: number,
  id: string
): Promise<{ deleted: true; id: string }> {
  return withB31Oracle(
    event,
    async connection => {
      try {
        await lockPushOwner(connection, userId);
        const removed = await v2Execute(
          connection,
          'DELETE FROM n_push_subscriptions WHERE subscription_id = :id AND user_id = :user_id',
          { id, user_id: userId },
          false
        );
        if (removed === 0) b31NotFound('Push 订阅不存在');
        if (removed !== 1) b31Throw(503, '推送订阅暂不可用');
        await connection.commit();
        return { deleted: true as const, id };
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

// Export jobs must stay available to the owner across restarts and instances.
function exportUnavailable(): never {
  return b31Throw(503, '导出服务暂不可用，请稍后重试');
}

export async function b31CreateAccountExportJob(
  event: H3Event,
  userId: number,
  format: ExportFormat,
  data: Required<AccountExportDataInput> | 'queue'
): Promise<ExportJobRecord> {
  if (data !== 'queue' && (!Array.isArray(data?.posts) || !Array.isArray(data.bookmarks))) exportUnavailable();

  return withB31Oracle(
    event,
    async connection => {
      try {
        const owner = await v2One(connection, 'SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE', {
          user_id: userId
        });
        if (!owner) exportUnavailable();
        await v2Execute(
          connection,
          `UPDATE n_account_export_jobs
           SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL
           WHERE user_id = :user_id AND ${EXPORT_EXPIRED}
             AND (status != 'expired' OR artifact_bytes IS NOT NULL OR payload_base64 IS NOT NULL)`,
          { user_id: userId },
          false
        );
        const active = await v2One(
          connection,
          `SELECT job_id FROM n_account_export_jobs
           WHERE user_id = :user_id AND status IN ('pending','running')`,
          { user_id: userId }
        );
        if (active) b31Conflict('已有进行中的导出任务');

        const clock = await v2One(connection,
          `SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), '${EXPORT_UTC_FORMAT}') AS export_utc FROM dual`);
        const createdAt = clock?.EXPORT_UTC;
        if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
            new Date(createdAt).toISOString() !== createdAt) exportUnavailable();
        const expiresAt = new Date(Date.parse(createdAt) + EXPORT_TTL_SECONDS * 1000).toISOString();
        const built = data === 'queue' ? null : buildAccountExportPayload(userId, format, createdAt, data);
        const jobId = (built ? '' : 'q1-') + randomUUID().replaceAll('-', '');
        const status = built ? 'ready' : 'pending';

        const inserted = await v2Execute(
          connection,
          `INSERT INTO n_account_export_jobs (
            job_id, user_id, export_format, status, content_type, artifact_bytes, payload_base64, created_at, expires_at
          ) VALUES (
            :job_id, :user_id, :export_format, :status, :content_type, :artifact_bytes, :payload_base64,
            TO_TIMESTAMP(:created_at, '${EXPORT_UTC_FORMAT}'), TO_TIMESTAMP(:expires_at, '${EXPORT_UTC_FORMAT}')
          )`,
          {
            job_id: jobId,
            user_id: userId,
            export_format: format,
            status,
            content_type: built?.contentType ?? 'application/octet-stream',
            artifact_bytes: built?.payload.length ?? null,
            payload_base64: built?.payload.toString('base64') ?? null,
            created_at: createdAt,
            expires_at: expiresAt
          },
          false
        );
        if (inserted !== 1) exportUnavailable();
        const saved = await v2One(
          connection,
          B31_ORACLE_SQL.getExportStatus,
          { job_id: jobId, user_id: userId }
        );
        if (!saved) exportUnavailable();
        const mapped = mapExportJobRow(saved);
        if (mapped.id !== jobId || mapped.userId !== userId || mapped.status !== status ||
            mapped.createdAt !== createdAt || mapped.expiresAt !== expiresAt ||
            saved.EXPORT_FORMAT !== format || mapped.artifactBytes !== (built?.payload.length ?? null)) {
          exportUnavailable();
        }
        await connection.commit();
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

async function cleanExpiredExport(
  connection: oracledb.Connection,
  row: Record<string, unknown>,
  userId: number,
  jobId: string
): Promise<boolean> {
  if (row.IS_EXPIRED === 0 && row.STATUS !== 'expired') return false;
  if (row.IS_EXPIRED !== 1) exportUnavailable();
  const count = await v2Execute(
    connection,
    `UPDATE n_account_export_jobs
     SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL
     WHERE job_id = :job_id AND user_id = :user_id AND ${EXPORT_EXPIRED}`,
    { job_id: jobId, user_id: userId },
    false
  );
  if (count !== 1) exportUnavailable();
  await connection.commit();
  return true;
}

export async function b31GetAccountExportStatus(
  event: H3Event,
  userId: number,
  jobId: string
): Promise<ExportJobRecord> {
  return withB31Oracle(
    event,
    async connection => {
      try {
        if (jobId === 'latest') {
          const latest = await v2One(connection,
            `SELECT job_id FROM n_account_export_jobs
             WHERE user_id = :user_id AND status IN ('pending','running','ready','failed')
               AND expires_at > SYS_EXTRACT_UTC(SYSTIMESTAMP)
             ORDER BY CASE WHEN status IN ('pending','running') THEN 0 ELSE 1 END, created_at DESC, job_id DESC
             FETCH FIRST 1 ROW ONLY`, { user_id: userId });
          if (!latest) b31NotFound('导出任务不存在');
          jobId = v2String(latest.JOB_ID);
        }
        const row = await v2One(
          connection,
          B31_ORACLE_SQL.getExportStatus,
          { job_id: jobId, user_id: userId }
        );
        if (!row) b31NotFound('导出任务不存在');
        const mapped = mapExportJobRow(row);
        if (await cleanExpiredExport(connection, row, userId, jobId)) {
          return { ...mapped, status: 'expired', artifactBytes: null, errorCode: null, failedAt: null };
        }
        return mapped;
      } catch (error) {
        try { await connection.rollback(); } catch {}
        throw error;
      }
    }
  );
}

export async function b31DownloadAccountExport(
  event: H3Event,
  userId: number,
  jobId: string
): Promise<{ contentType: string; payload: Buffer }> {
  return withB31Oracle(
    event,
    async connection => {
      const { rows } = await connection.execute<Record<string, unknown>>(
        B31_ORACLE_SQL.getExportJob,
        { job_id: jobId, user_id: userId },
        CLOB_STRING_FETCH
      );
      const row = rows?.[0];
      if (!row) b31NotFound('导出任务不存在');
      const mapped = mapExportJobRow(row);
      let expired: boolean;
      try {
        expired = await cleanExpiredExport(connection, row, userId, jobId);
      } catch {
        try { await connection.rollback(); } catch {}
        exportUnavailable();
      }
      if (expired) b31Gone('导出链接已过期并清理');
      if (mapped.status === 'failed') b31Conflict('导出失败，请重新发起导出');
      const b64 = row.PAYLOAD_BASE64 === null || row.PAYLOAD_BASE64 === undefined ? '' : v2String(row.PAYLOAD_BASE64);
      if (mapped.status !== 'ready') b31Conflict('导出任务尚未就绪');
      const payload = Buffer.from(b64, 'base64');
      if (!payload.length || payload.length !== mapped.artifactBytes || payload.toString('base64') !== b64) {
        exportUnavailable();
      }
      return {
        contentType: v2String(row.CONTENT_TYPE) || 'application/octet-stream',
        payload
      };
    }
  );
}
