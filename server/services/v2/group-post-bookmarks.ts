import { getRouterParam, setResponseHeader, type H3Event } from 'h3';
import type oracledb from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import {
  v2Auth,
  v2BadRequest,
  v2Boolean,
  v2DateString,
  v2Execute,
  v2NotFound,
  v2Number,
  v2Ok,
  v2One,
  v2Page,
  v2PageMeta,
  v2Rows,
  v2String
} from '~/server/utils/v2';
import { v2MediaUrlArray, v2RequirePublicUser } from '~/server/models/v2';
import { hasNoDirectExtrasTable, isMissingDirectExtras } from './direct-media-links';
import { withGroupContentWrite } from './groups';
import { readPostMarkdown } from './post-markdown';
import { readPostPoll } from './post-polls';

const BOOKMARK_TABLE_PRESENT_SQL =
  "SELECT 1 AS present FROM user_tables WHERE table_name = 'N_GROUP_POST_BOOKMARKS'";

const BOOKMARK_EXISTS_SQL =
  'SELECT 1 AS marked FROM n_group_post_bookmarks WHERE user_id = :user_id AND post_id = :post_id';

const GROUP_POST_EXISTS_SQL =
  'SELECT post_id, group_id, author_id FROM n_group_posts WHERE group_id = :group_id AND post_id = :post_id AND is_deleted = 0';

const GROUP_AUTHOR_VISIBLE_SQL = `SELECT 1 AS visible FROM n_users u
WHERE u.user_id = :author_id AND u.is_active = 1
  AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
       OR (b.target_user_id = :viewer_id AND b.user_id = u.user_id))`;

const INSERT_GROUP_BOOKMARK_SQL = `INSERT INTO n_group_post_bookmarks (user_id, group_id, post_id)
SELECT :user_id, :group_id, :post_id FROM dual
WHERE NOT EXISTS (
  SELECT 1 FROM n_group_post_bookmarks
  WHERE user_id = :user_id AND post_id = :post_id
)`;

const DELETE_GROUP_BOOKMARK_SQL =
  'DELETE FROM n_group_post_bookmarks WHERE user_id = :user_id AND group_id = :group_id AND post_id = :post_id';

export const MY_GROUP_BOOKMARKS_SQL = `WITH visible_bookmarks AS (
  SELECT b.post_id, b.group_id, b.created_at AS bookmarked_at,
    g.name AS group_name, g.slug AS group_slug,
    p.author_id, p.content, p.media_urls, p.is_pinned, p.is_announcement,
    p.likes_count, p.comments_count, p.views_count, p.created_at, p.updated_at,
    CASE WHEN EXISTS (SELECT 1 FROM n_group_post_likes l
      WHERE l.post_id = p.post_id AND l.user_id = :viewer_id) THEN 1 ELSE 0 END AS is_liked_by_me,
    ROW_NUMBER() OVER (ORDER BY b.created_at DESC, b.post_id DESC) AS rn
  FROM n_group_post_bookmarks b
  JOIN n_group_posts p ON p.post_id = b.post_id AND p.group_id = b.group_id AND p.is_deleted = 0
  JOIN n_groups g ON g.group_id = p.group_id AND g.is_active = 1 AND g.is_deleted = 0
    AND (g.privacy = 'public' OR EXISTS (SELECT 1 FROM n_group_members m
      WHERE m.group_id = g.group_id AND m.user_id = :viewer_id AND m.status = 'active'))
  JOIN n_users post_author ON post_author.user_id = p.author_id AND post_author.is_active = 1
  WHERE b.user_id = :viewer_id
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks blk
      WHERE (blk.user_id = :viewer_id AND blk.target_user_id = p.author_id)
         OR (blk.target_user_id = :viewer_id AND blk.user_id = p.author_id))
)
SELECT t.total, r.post_id, r.group_id, r.group_name, r.group_slug, r.bookmarked_at,
  r.author_id, r.content, r.media_urls, r.is_pinned, r.is_announcement,
  r.likes_count, r.comments_count, r.views_count, r.created_at, r.updated_at, r.is_liked_by_me
FROM (SELECT COUNT(*) AS total FROM visible_bookmarks) t
LEFT JOIN visible_bookmarks r ON r.rn BETWEEN :start_row AND :end_row
ORDER BY r.rn`;

function parsePositiveId(event: H3Event, name: string, label: string): number {
  const raw = (getRouterParam(event, name) || '').trim();
  if (!/^[1-9]\d{0,14}$/.test(raw)) v2BadRequest(label);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) v2BadRequest(label);
  return id;
}

export async function readGroupPostBookmarked(
  connection: oracledb.Connection,
  viewerId: number,
  postId: number
): Promise<boolean> {
  if (!viewerId || !postId) return false;
  try {
    return Boolean(await v2One(connection, BOOKMARK_EXISTS_SQL, { user_id: viewerId, post_id: postId }));
  } catch (error) {
    if (!isMissingDirectExtras(error)) throw error;
    if (await hasNoDirectExtrasTable(connection, BOOKMARK_TABLE_PRESENT_SQL)) return false;
    v2ServiceUnavailable();
  }
}

export async function v2BookmarkGroupPost(
  event: H3Event,
  connection: oracledb.Connection,
  bookmarked: boolean
): Promise<V2Response<{ post_id: number; group_id: number; is_bookmarked: boolean }>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event);
  const groupId = parsePositiveId(event, 'id', 'id 参数错误');
  const postId = parsePositiveId(event, 'post_id', 'post_id 参数错误');
  await requireFeatureSchema(connection, 'group-post-bookmarks');
  return withGroupContentWrite(connection, auth.userId, groupId, async () => {
    const post = await v2One(connection, GROUP_POST_EXISTS_SQL, { group_id: groupId, post_id: postId });
    if (!post) v2NotFound('群组帖子不存在');
    const authorId = v2Number(post.AUTHOR_ID);
    const visibleBefore = await v2One(connection, GROUP_AUTHOR_VISIBLE_SQL, {
      viewer_id: auth.userId,
      author_id: authorId
    });
    if (!visibleBefore) v2NotFound('群组帖子不存在');

    if (bookmarked) {
      await v2Execute(
        connection,
        INSERT_GROUP_BOOKMARK_SQL,
        { user_id: auth.userId, group_id: groupId, post_id: postId },
        false
      );
    } else {
      await v2Execute(
        connection,
        DELETE_GROUP_BOOKMARK_SQL,
        { user_id: auth.userId, group_id: groupId, post_id: postId },
        false
      );
    }

    const visibleAfter = await v2One(connection, GROUP_AUTHOR_VISIBLE_SQL, {
      viewer_id: auth.userId,
      author_id: authorId
    });
    if (!visibleAfter) v2NotFound('群组帖子不存在');

    return v2Ok({
      post_id: postId,
      group_id: groupId,
      is_bookmarked: bookmarked
    });
  });
}

export interface V2BookmarkedGroupPost extends V2GroupPost {
  group_name: string;
  group_slug: string;
  bookmarked_at: string;
}

export async function v2ListMyGroupBookmarks(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2BookmarkedGroupPost[]>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event);
  const page = v2Page(event);
  await requireFeatureSchema(connection, 'group-post-bookmarks');
  const rows = await v2Rows(connection, MY_GROUP_BOOKMARKS_SQL, {
    viewer_id: auth.userId,
    start_row: page.start,
    end_row: page.end
  });
  const total = v2Number(rows[0]?.TOTAL);
  const items = await Promise.all(
    rows
      .filter(row => row.POST_ID != null)
      .map(async row => {
        const postId = v2Number(row.POST_ID);
        const poll = await readPostPoll(connection, auth.userId, 'group', postId, true);
        const markdown = await readPostMarkdown(connection, 'group', postId);
        return {
          ...(markdown === undefined ? {} : { markdown }),
          post_id: postId,
          group_id: v2Number(row.GROUP_ID),
          group_name: v2String(row.GROUP_NAME),
          group_slug: v2String(row.GROUP_SLUG),
          bookmarked_at: v2DateString(row.BOOKMARKED_AT) || '',
          author: await v2RequirePublicUser(connection, auth.userId, v2Number(row.AUTHOR_ID)),
          content: v2String(row.CONTENT),
          ...(poll ? { poll } : {}),
          media_urls: v2MediaUrlArray(row.MEDIA_URLS),
          is_pinned: v2Boolean(row.IS_PINNED),
          is_announcement: v2Boolean(row.IS_ANNOUNCEMENT),
          likes_count: v2Number(row.LIKES_COUNT),
          comments_count: v2Number(row.COMMENTS_COUNT),
          views_count: v2Number(row.VIEWS_COUNT),
          is_liked_by_me: v2Boolean(row.IS_LIKED_BY_ME),
          is_bookmarked_by_me: true,
          created_at: v2DateString(row.CREATED_AT) || '',
          updated_at: v2DateString(row.UPDATED_AT) || ''
        };
      })
  );
  return v2Ok(items, 'success', v2PageMeta(page.page, page.page_size, total));
}
