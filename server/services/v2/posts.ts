/// <reference path="../../types/v2.d.ts" />

// 本文件是 v2 帖子、评论、互动与话题的核心服务层。
// 涵盖多模式信息流查询（首页/推荐/热门/关注/提及/收藏/点赞/话题/回复/转发）、帖子发布与更新（含投票、Markdown、修订快照与私有媒体校验）、
// 点赞/收藏/转发、评论树读写与点赞以及话题搜索分析。
// 核心不变量：写操作统一受发布封禁校验约束；帖子编辑与媒体绑定按行锁/升序锁防竞态死锁；互动 SQL 均复核 fn_can_view_post 与双向拉黑过滤防 TOCTOU。

import { requirePublishAccess } from './moderation-publish-policy';
import { v2RequireInteractionVisibility } from './post-interaction-access';
import { attachPostPoll, readPollCreation } from './post-polls';
import { attachPostMarkdown, readPostMarkdownInput, updatePostMarkdown } from './post-markdown';
import { requireFeatureSchema } from '~/server/database/readiness';
import feedbackSql from '../../../specifications/requirements/recommendation-feedback.json';
import homeFeedSql from '../../../specifications/requirements/home-feed.json';
import { getQuery, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import {
  v2Auth,
  v2BadRequest,
  v2Body,
  v2Boolean,
  v2Count,
  v2DateString,
  v2Execute,
  v2NextId,
  v2NotFound,
  v2Null,
  v2Number,
  v2NumberArray,
  v2Ok,
  v2One,
  v2Page,
  v2PageMeta,
  v2OptionalAuth,
  v2QueryString,
  v2RequiredNumber,
  v2RequiredString,
  v2Rows,
  v2String,
  v2StringArray,
  v2Unauthorized,
  v2Unprocessable
} from '~/server/utils/v2';
import {
  v2CommentCount,
  v2MapComment,
  v2MapPost,
  v2PostCountSql,
  v2PostSelectSql,
  v2RequirePostById,
  v2SortOrder,
  v2VisiblePostCommentScope
} from '~/server/models/v2';
import { v2CreateNotification } from './notifications';
import { canBindMedia, postRetainsPrivateMedia } from './private-media-binding';

// 帖子列表支持的查询视角模式
type V2PostListMode =
  | 'all'
  | 'trending'
  | 'user'
  | 'me'
  | 'bookmarks'
  | 'likes'
  | 'tag'
  | 'replies'
  | 'retweets';

// 帖子列表查询控制参数（可附加用户、目标帖、话题或收藏夹子过滤条件）
interface V2PostListOptions {
  mode: V2PostListMode;
  user_id?: number;
  post_id?: number;
  tag_name?: string;
  bookmarkFilter?: { clause: string; binds: Record<string, number> };
}

// 帖子局部更新请求载荷：undefined 表示未提交该字段，null 表示显式清空可空字段
interface V2UpdatePostPayload {
  markdown?: string | null;
  content?: string;
  visibility?: V2CreatePostPayload['visibility'];
  language?: string;
  location?: string | null;
  media_ids?: number[];
  tag_names?: string[];
  mention_user_ids?: number[];
}

/** 查询用于通知文案展示的用户昵称（缺失昵称时回退用户名，兜底返回“有人”）。 */
async function v2UserDisplayName(
  connection: oracledb.Connection,
  userId: number
): Promise<string> {
  const row = await v2One(
    connection,
    `
    SELECT COALESCE(display_name, username) AS name
    FROM n_users
    WHERE user_id = :user_id
    `,
    { user_id: userId }
  );
  return v2String(row?.NAME, '有人');
}

/** 查询未删除帖子的作者 ID，用于组装回复/转发/点赞通知接收人。 */
async function v2PostAuthorId(
  connection: oracledb.Connection,
  postId: number | null | undefined
): Promise<number | null> {
  if (!postId) return null;
  const row = await v2One(
    connection,
    `
    SELECT author_id
    FROM n_posts
    WHERE post_id = :post_id
      AND is_deleted = 0
    `,
    { post_id: postId }
  );
  return row ? v2Number(row.AUTHOR_ID) : null;
}

/** 查询未删除评论的作者 ID，用于评论二级回复通知。 */
async function v2CommentAuthorId(
  connection: oracledb.Connection,
  commentId: number | null | undefined
): Promise<number | null> {
  if (!commentId) return null;
  const row = await v2One(
    connection,
    `
    SELECT user_id
    FROM n_comments
    WHERE comment_id = :comment_id
      AND is_deleted = 0
    `,
    { comment_id: commentId }
  );
  return row ? v2Number(row.USER_ID) : null;
}

/** 构造“我赞过的帖子”列表排序子句：`newest`/`oldest` 按当前用户点赞时间排序，`popular` 按互动分排序。 */
function v2LikedPostSortOrder(sort: string): string {
  if (sort === 'oldest') {
    return `ORDER BY (
      SELECT MAX(l.created_at)
      FROM n_post_likes l
      WHERE l.post_id = v.post_id
        AND l.user_id = :viewer_id
    ) ASC`;
  }
  if (sort === 'popular') {
    return 'ORDER BY v.engagement_score DESC, v.created_at DESC';
  }
  return `ORDER BY (
    SELECT MAX(l.created_at)
    FROM n_post_likes l
    WHERE l.post_id = v.post_id
      AND l.user_id = :viewer_id
  ) DESC`;
}

/** 压缩空白并截断正文生成通知摘要文本。 */
function v2NotificationExcerpt(value: string, maxLength = 160): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength)}...`;
}

/** 截取帖子正文前 4000 字符并格式化为通知摘要。 */
async function v2PostExcerpt(
  connection: oracledb.Connection,
  postId: number | null | undefined
): Promise<string | null> {
  if (!postId) return null;
  const row = await v2One(
    connection,
    `
    SELECT DBMS_LOB.SUBSTR(content, 4000, 1) AS content
    FROM n_posts
    WHERE post_id = :post_id
      AND is_deleted = 0
    `,
    { post_id: postId }
  );
  const content = v2String(row?.CONTENT);
  return content ? v2NotificationExcerpt(content) : null;
}

// 评论通知所需的上下文快照（作者、所属帖子与正文摘要）
interface V2CommentNotificationContext {
  authorId: number;
  postId: number;
  excerpt: string | null;
}

/** 查询未删除评论的作者、归属帖子及截断摘要。 */
async function v2CommentNotificationContext(
  connection: oracledb.Connection,
  commentId: number | null | undefined
): Promise<V2CommentNotificationContext | null> {
  if (!commentId) return null;
  const row = await v2One(
    connection,
    `
    SELECT
      user_id,
      post_id,
      DBMS_LOB.SUBSTR(content, 4000, 1) AS content
    FROM n_comments
    WHERE comment_id = :comment_id
      AND is_deleted = 0
    `,
    { comment_id: commentId }
  );
  if (!row) return null;
  const content = v2String(row.CONTENT);
  return {
    authorId: v2Number(row.USER_ID),
    postId: v2Number(row.POST_ID),
    excerpt: content ? v2NotificationExcerpt(content) : null
  };
}

/** 校验帖子可见性枚举白名单。 */
function v2PostVisibility(value: string): string {
  if (
    value === 'public' ||
    value === 'followers' ||
    value === 'mentioned' ||
    value === 'private'
  ) {
    return value;
  }
  v2BadRequest('visibility 参数错误');
}

/** 规范并校验帖子语言标签（默认 `zh`，支持简化 BCP-47 格式如 `en` / `zh-cn`）。 */
function v2PostLanguage(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return 'zh';
  if (/^[a-z]{2}(-[a-z0-9]{2,7})?$/.test(normalized)) {
    return normalized.slice(0, 10);
  }
  v2BadRequest('language 参数错误');
}

/** 根据互斥的引用字段推导帖子类型（`reply` / `repost` / `quote` / `post`），同时传入多个引用字段时报错。 */
function v2PostType(payload: V2CreatePostPayload): string {
  const refs = [
    payload.reply_to_post_id,
    payload.repost_of_post_id,
    payload.quoted_post_id
  ].filter(value => value !== undefined && value !== null);
  if (refs.length > 1) v2BadRequest('引用字段只能传一个');
  if (payload.reply_to_post_id) return 'reply';
  if (payload.repost_of_post_id) return 'repost';
  if (payload.quoted_post_id) return 'quote';
  return 'post';
}

/** 解析发帖请求体，兼容 snake_case 与 camelCase 字段，并联动投票与 Markdown 输入校验。 */
async function v2ReadCreatePostPayload(
  event: H3Event
): Promise<V2CreatePostPayload> {
  const body = await v2Body(event);
  return {
    poll: readPollCreation(body.poll),
    markdown: readPostMarkdownInput(body.markdown),
    content: v2String(body.content),
    visibility: v2PostVisibility(
      v2String(body.visibility, 'public')
    ) as V2CreatePostPayload['visibility'],
    media_ids: v2NumberArray(
      v2BodyField(body, 'media_ids', 'mediaIds')
    ),
    tag_names: v2StringArray(
      v2BodyField(body, 'tag_names', 'tagNames')
    ),
    mention_user_ids: v2NumberArray(
      v2BodyField(
        body,
        'mention_user_ids',
        'mentionUserIds'
      )
    ),
    reply_to_post_id: v2RequiredOptionalNumber(
      v2BodyField(
        body,
        'reply_to_post_id',
        'replyToPostId'
      )
    ),
    repost_of_post_id: v2RequiredOptionalNumber(
      v2BodyField(
        body,
        'repost_of_post_id',
        'repostOfPostId'
      )
    ),
    quoted_post_id: v2RequiredOptionalNumber(
      v2BodyField(
        body,
        'quoted_post_id',
        'quotedPostId'
      )
    ),
    location: v2String(body.location)
  };
}

/** 优先读取 snake_case 字段，未出现时回退 camelCase 别名。 */
function v2BodyField(
  body: Record<string, unknown>,
  primaryKey: string,
  fallbackKey: string
): unknown {
  return Object.prototype.hasOwnProperty.call(
    body,
    primaryKey
  )
    ? body[primaryKey]
    : body[fallbackKey];
}

/** 判断请求体中是否显式传入了指定字段（或其 camelCase 别名），用于局部 PATCH 变更检测。 */
function v2HasBodyField(
  body: Record<string, unknown>,
  primaryKey: string,
  fallbackKey?: string
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(body, primaryKey) ||
    (fallbackKey
      ? Object.prototype.hasOwnProperty.call(body, fallbackKey)
      : false)
  );
}

/** 解析可选的正整数 ID：未传返回 `undefined`，空值/空串返回 `null`，非正整数直接返回 400。 */
function v2RequiredOptionalNumber(
  value: unknown
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const id = Number(value);
    if (Number.isSafeInteger(id)) return id;
  }
  v2BadRequest('id 参数错误');
}

/** 解析帖子局部更新（PATCH/PUT）请求体，仅填充客户端显式传入的字段以保留未提及项的原值。 */
async function v2ReadUpdatePostPayload(
  event: H3Event
): Promise<V2UpdatePostPayload> {
  const body = await v2Body(event);
  const payload: V2UpdatePostPayload = {};

  if (v2HasBodyField(body, 'markdown')) {
    payload.markdown = body.markdown === null ? null : readPostMarkdownInput(body.markdown);
  }
  if (v2HasBodyField(body, 'content')) {
    payload.content = v2String(body.content);
  }
  if (v2HasBodyField(body, 'visibility')) {
    payload.visibility = v2PostVisibility(
      v2String(body.visibility)
    ) as V2CreatePostPayload['visibility'];
  }
  if (v2HasBodyField(body, 'language')) {
    payload.language = v2PostLanguage(v2String(body.language));
  }
  if (v2HasBodyField(body, 'location')) {
    payload.location = v2String(body.location) || null;
  }
  if (v2HasBodyField(body, 'media_ids', 'mediaIds')) {
    payload.media_ids = v2NumberArray(
      v2BodyField(body, 'media_ids', 'mediaIds')
    );
  }
  if (v2HasBodyField(body, 'tag_names', 'tagNames')) {
    payload.tag_names = v2StringArray(
      v2BodyField(body, 'tag_names', 'tagNames')
    );
  }
  if (
    v2HasBodyField(
      body,
      'mention_user_ids',
      'mentionUserIds'
    )
  ) {
    payload.mention_user_ids = v2NumberArray(
      v2BodyField(
        body,
        'mention_user_ids',
        'mentionUserIds'
      )
    );
  }

  return payload;
}

/**
 * 统一的多模式帖子列表与搜索入口。
 * 支持全站、热门、个人/他人主页、收藏（含收藏夹子过滤）、点赞、话题、回复/转发子流、关注流、提及流与关键词搜索；
 * 登录用户访问推荐/热门信息流时自动关闭响应缓存，并在推荐反馈 schema 就绪时接入个性化过滤与降权排序。
 */
export async function v2ListPosts(
  event: H3Event,
  connection: oracledb.Connection,
  options: V2PostListOptions = { mode: 'all' }
): Promise<V2Response<V2Post[]>> {
  const auth = v2OptionalAuth(event);
  const viewerId = auth?.userId ?? null;
  const page = v2Page(event);
  // 热门模式强制按互动热度排序，其余模式读取查询参数 sort（默认 newest）
  const sort =
    options.mode === 'trending'
      ? 'popular'
      : v2QueryString(event, 'sort', 'newest');
  const timeline = v2QueryString(event, 'timeline', 'home');
  const q = v2QueryString(event, 'q').trim().toLowerCase();
  const tagSearch = q.replace(/^#+/, '').trim();
  const binds: Record<string, string | number | null> = {
    viewer_id: viewerId
  };
  const where: string[] = [];
  // 涉及个人隐私或关注关系的视图强制要求已登录
  const requiresAuth =
    ['me', 'bookmarks', 'likes'].includes(options.mode) ||
    ['mentions', 'following'].includes(timeline);

  if (requiresAuth && !auth) {
    v2Unauthorized();
  }

  if (options.mode === 'user' && options.user_id) {
    where.push('AND v.author_id = :author_id');
    binds.author_id = options.user_id;
  }
  if (options.mode === 'me') {
    where.push('AND v.author_id = :author_id');
    binds.author_id = auth!.userId;
  }
  if (options.mode === 'bookmarks') {
    where.push(`
      AND EXISTS (
        SELECT 1
        FROM n_post_bookmarks b
        WHERE b.post_id = v.post_id
          AND b.user_id = :viewer_id
      )
    `);
    if (options.bookmarkFilter) {
      where.push(options.bookmarkFilter.clause);
      Object.assign(binds, options.bookmarkFilter.binds);
    }
  }
  if (options.mode === 'likes') {
    where.push(`
      AND EXISTS (
        SELECT 1
        FROM n_post_likes l
        WHERE l.post_id = v.post_id
          AND l.user_id = :viewer_id
      )
    `);
  }
  if (options.mode === 'tag' && options.tag_name) {
    where.push(`
      AND EXISTS (
        SELECT 1
        FROM n_post_tags pt
        JOIN n_tags t ON t.tag_id = pt.tag_id
        WHERE pt.post_id = v.post_id
          AND t.name_lower = LOWER(:tag_name)
      )
    `);
    binds.tag_name = options.tag_name;
  }
  if (options.mode === 'replies' && options.post_id) {
    where.push('AND v.reply_to_post_id = :target_post_id');
    binds.target_post_id = options.post_id;
  }
  if (options.mode === 'retweets' && options.post_id) {
    where.push('AND v.repost_of_post_id = :target_post_id');
    binds.target_post_id = options.post_id;
  }
  if (timeline === 'mentions') {
    where.push(`
      AND EXISTS (
        SELECT 1
        FROM n_post_mentions pm
        WHERE pm.post_id = v.post_id
          AND pm.mentioned_user_id = :viewer_id
      )
    `);
  }
  if (timeline === 'following') {
    where.push(`
      AND EXISTS (
        SELECT 1
        FROM n_user_follows f
        WHERE f.follower_id = :viewer_id
          AND f.following_id = v.author_id
          AND f.status = 'active'
      )
    `);
  }
  if (q) {
    where.push(`
      AND (
        LOWER(DBMS_LOB.SUBSTR(v.content, 4000, 1)) LIKE :q
        OR LOWER(NVL(v.location, '')) LIKE :q
        OR EXISTS (
          SELECT 1
          FROM n_post_tags pt
          JOIN n_tags t ON t.tag_id = pt.tag_id
          WHERE pt.post_id = v.post_id
            AND t.name_lower LIKE :tag_q
        )
      )
    `);
    binds.q = `%${q}%`;
    binds.tag_q = `%${tagSearch || q}%`;
  }

  // 仅当登录用户浏览非搜索/非关注/非提及的全站或热门流时启用个性化反馈过滤，并禁止中间缓存泄露个人偏好
  const recommendationFeed = viewerId !== null && ['all', 'trending'].includes(options.mode) &&
    timeline !== 'following' && timeline !== 'mentions' && !q;
  const explicitRecommendation = options.mode === 'all' && timeline === 'recommended' && !q;
  if (recommendationFeed) setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const personalize = recommendationFeed && Boolean(await v2One(connection, feedbackSql.schema));
  if (personalize) where.push(feedbackSql.feedFilter);
  const baseOrder = options.mode === 'likes' ? v2LikedPostSortOrder(sort) : v2SortOrder(sort);
  // 显式推荐流：未登录按新鲜度排序，已登录按 home-feed 策略得分降序 + 新鲜度兜底
  const rankedOrder = viewerId === null ? homeFeedSql.recommendationRecency :
    `(${homeFeedSql.recommendationScore}) DESC, ${homeFeedSql.recommendationRecency}`;
  const order = explicitRecommendation ? `ORDER BY ${rankedOrder}` : baseOrder;

  const extraWhere = where.join('\n');
  const total = await v2Count(
    connection,
    v2PostCountSql(extraWhere),
    binds
  );
  // 启用个性化时将反馈权重排序前置到 ORDER BY，显式推荐流外层补充 ORDER BY rn 保持窗口排名稳定
  const rankedPage = v2PostSelectSql(extraWhere).replace(
    '__ORDER_BY__', personalize ? order.replace('ORDER BY ', `ORDER BY ${feedbackSql.feedOrder}, `) : order
  );
  const rows = await v2Rows(
    connection,
    explicitRecommendation ? `${rankedPage} ORDER BY rn` : rankedPage,
    {
      ...binds,
      start_row: page.start,
      end_row: page.end
    }
  );
  const posts = await Promise.all(
    rows.map(row => v2MapPost(connection, viewerId, row))
  );
  return v2Ok(
    posts,
    'success',
    v2PageMeta(page.page, page.page_size, total)
  );
}

/** HTTP 发帖入口：解析请求体并允许路由层通过 `override` 注入固定引用字段（如快捷回复/转发）。 */
export async function v2CreatePost(
  event: H3Event,
  connection: oracledb.Connection,
  override?: Partial<V2CreatePostPayload>
): Promise<V2Response<V2Post>> {
  const payload = {
    ...(await v2ReadCreatePostPayload(event)),
    ...override
  };
  return await v2CreatePostFromPayload(
    event,
    connection,
    payload
  );
}

/**
 * 事务性执行发帖并派发创建后通知：
 * 保证所有附表（媒体、标签、提及、投票、Markdown）与主帖在同一事务内原子提交，提交后再触发通知与详情回读。
 */
async function v2CreatePostFromPayload(
  event: H3Event,
  connection: oracledb.Connection,
  payload: V2CreatePostPayload
): Promise<V2Response<V2Post>> {
  const { userId } = v2Auth(event);
  let created: Awaited<ReturnType<typeof v2InsertPost>>;
  try {
    created = await v2InsertPost(connection, userId, payload);
    await connection.commit();
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      throw new Error('Post transaction rollback failed');
    }
    throw error;
  }
  const { postId, postType } = created;
  // 仅在事务成功提交后派发通知，避免回滚后产生幽灵通知
  await v2NotifyPostCreated(connection, userId, postId, postType, payload);

  return v2Ok(
    await v2RequirePostById(connection, userId, postId),
    postType === 'repost' ? 'retweet created' : 'post created'
  );
}

/**
 * 在调用方既有未提交事务中插入新帖及其全部关联资源（媒体、标签、提及、可选投票与 Markdown）。
 * 核心校验：投票与 Markdown 仅限普通帖；引用/回复/转发源帖需同时通过前置互动可见性检查与 INSERT 条件原子复核；
 * 写前执行发布封禁校验，媒体绑定后再复核非纯转发帖不会出现“空正文且零附件”。
 */
export async function v2InsertPost(
  connection: oracledb.Connection, userId: number, payload: V2CreatePostPayload
): Promise<{ postId: number; postType: string }> {
  const postType = v2PostType(payload);
  // 投票与 Markdown 长文仅支持普通原帖，防止挂接到回复/转发/引用帖
  if (payload.poll) {
    if (postType !== 'post') v2BadRequest('只有普通帖可以附带投票');
    await requireFeatureSchema(connection, 'post-polls');
  }
  if (payload.markdown !== undefined) {
    if (postType !== 'post') v2BadRequest('只有普通帖支持 Markdown 长文');
    await requireFeatureSchema(connection, 'post-markdown');
  }
  if (
    postType !== 'repost' &&
    !v2String(payload.content).trim() &&
    (payload.media_ids?.length ?? 0) === 0
  ) {
    v2BadRequest('content 不能为空');
  }
  // 若指向源帖（回复/转发/引用），先核验当前用户有权与该源帖互动
  const sourcePostId = payload.reply_to_post_id ?? payload.repost_of_post_id ?? payload.quoted_post_id ?? null;
  if (sourcePostId !== null) {
    await v2RequireInteractionVisibility(connection, userId, sourcePostId);
  }
  const postId = await v2NextId(connection, 'seq_post_id');
  // 核验作者未被平台禁言或限制发帖
  await requirePublishAccess(connection,userId);
  // 若存在源帖，在 INSERT...SELECT 的 WHERE 中再次校验未删除与 fn_can_view_post 抵御并发删帖/改权限
  const inserted = await v2Execute(
      connection,
      `
    INSERT INTO n_posts (
      post_id,
      author_id,
      content,
      post_type,
      reply_to_post_id,
      repost_of_post_id,
      quoted_post_id,
      visibility,
      language,
      location
    ) SELECT
      :post_id,
      :author_id,
      :content,
      :post_type,
      :reply_to_post_id,
      :repost_of_post_id,
      :quoted_post_id,
      :visibility,
      'zh',
      :location
    FROM dual
    ${sourcePostId === null ? '' : `WHERE EXISTS (
      SELECT 1 FROM n_posts p WHERE p.post_id = :source_post_id AND p.is_deleted = 0
        AND fn_can_view_post(:author_id, p.post_id) = 1
    )`}
      `,
      {
        post_id: postId,
        author_id: userId,
        content: payload.content || null,
        post_type: postType,
        reply_to_post_id: payload.reply_to_post_id ?? null,
        repost_of_post_id: payload.repost_of_post_id ?? null,
        quoted_post_id: payload.quoted_post_id ?? null,
        visibility: payload.visibility || 'public',
        location: payload.location || null,
        ...(sourcePostId === null ? {} : {source_post_id: sourcePostId})
      },
      false
    );
  if (inserted === 0) v2NotFound('帖子不存在');
  const attachedMedia = await v2AttachPostMedia(
      connection,
      postId,
      userId,
      payload.media_ids ?? [],
      payload.visibility || 'public'
    );
  // 附件去重/过滤后再次校验，避免纯空正文且附件最终为空的非转发帖落库
  if (postType !== 'repost' && !v2String(payload.content).trim() && attachedMedia === 0) {
    v2BadRequest('content 不能为空');
  }
  await v2AttachPostTags(connection, postId, payload.tag_names ?? [], false);
  await v2AttachPostMentions(connection, postId, payload.mention_user_ids ?? [], false);
  if (payload.poll) await attachPostPoll(connection, 'post', postId, payload.poll);
  if (payload.markdown !== undefined) await attachPostMarkdown(connection, 'post', postId, payload.markdown);
  return { postId, postType };
}

/**
 * 事务性局部更新已有帖子（正文、可见性、语言、地点、媒体、标签、提及、Markdown）。
 * 关键不变量：
 * 1. 先对目标 `n_posts` 行加 `FOR UPDATE` 排他锁，校验未删除、本人归属及发布权限；
 * 2. 若将帖子转为 `public` 且未同步替换附件，但原帖保留有私有媒体，则拒绝公开化防隐私外泄；
 * 3. 若调用方传入 `stageRevision` 且目标为普通帖，在覆写前归档旧版本修订快照；
 * 4. 所有标量列与关联附表变更在同一事务内原子提交，任一环节失败全部回滚。
 */
export async function v2UpdatePost(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number,
  stageRevision?: import('./post-revision-write').StagePostRevision
): Promise<V2Response<V2Post>> {
  const auth = v2Auth(event);
  const payload = await v2ReadUpdatePostPayload(event);
  try {
    await requirePublishAccess(connection,auth.userId);
    // 锁定目标帖子主行，序列化并发编辑、删帖与修订号递增
    const row = await v2One(
      connection,
      `
      SELECT
        author_id,
        is_deleted,
        post_type,
        visibility,
        DBMS_LOB.SUBSTR(content, 4000, 1) AS content
      FROM n_posts
      WHERE post_id = :post_id
      FOR UPDATE
      `,
      { post_id: postId }
    );
    if (!row || v2Boolean(row.IS_DELETED))
      v2NotFound('帖子不存在');
    if (v2Number(row.AUTHOR_ID) !== auth.userId) {
      v2Unprocessable('只能修改自己的帖子');
    }
    if (payload.markdown !== undefined) {
      if (v2String(row.POST_TYPE) !== 'post') v2BadRequest('只有普通帖支持 Markdown 长文');
      await requireFeatureSchema(connection, 'post-markdown');
    }
    const visibility = payload.visibility ?? v2String(row.VISIBILITY);
    // 阻止包含私有媒体的受限帖在不替换附件的情况下直接改为公开帖
    if (payload.visibility === 'public' && payload.media_ids === undefined &&
        await postRetainsPrivateMedia(connection, postId)) {
      v2BadRequest('附件不存在或无权使用');
    }

    // 在实际修改正文/Markdown 之前先对普通帖暂存旧版快照，同时取回完整旧正文
    const currentContent = stageRevision && v2String(row.POST_TYPE) === 'post'
      ? await stageRevision(connection, postId, payload) ?? ''
      : v2String(row.CONTENT);
    const nextContent =
      payload.content !== undefined
        ? payload.content
        : currentContent;
    // 计算更新后的有效附件数量，确保非转发帖不会变为“空正文且无附件”
    const nextMediaCount =
      payload.media_ids !== undefined
        ? [...new Set(payload.media_ids)].slice(0, 4).length
        : await v2Count(
            connection,
            `
            SELECT COUNT(*) AS total
            FROM n_post_media
            WHERE post_id = :post_id
            `,
            { post_id: postId }
          );
    if (
      v2String(row.POST_TYPE) !== 'repost' &&
      !nextContent.trim() &&
      nextMediaCount === 0
    ) {
      v2BadRequest('content 不能为空');
    }

    // 动态拼装本次需更新的标量字段
    const updateFields: string[] = [];
    const binds: Record<string, string | number | null> = {
      post_id: postId
    };
    if (payload.content !== undefined) {
      updateFields.push('content = :content');
      binds.content = payload.content || null;
    }
    if (payload.visibility !== undefined) {
      updateFields.push('visibility = :visibility');
      binds.visibility = payload.visibility;
    }
    if (payload.language !== undefined) {
      updateFields.push('language = :language');
      binds.language = payload.language;
    }
    if (payload.location !== undefined) {
      updateFields.push('location = :location');
      binds.location = payload.location || null;
    }

    const hasRelationChanges =
      payload.media_ids !== undefined ||
      payload.tag_names !== undefined ||
      payload.mention_user_ids !== undefined || payload.markdown !== undefined;

    // 即使只改关联表也刷新 n_posts.updated_at，以反映帖子最近编辑时间
    if (updateFields.length > 0 || hasRelationChanges) {
      const changed = await v2Execute(
        connection,
        `
        UPDATE n_posts
        SET ${[
          ...updateFields,
          'updated_at = CURRENT_TIMESTAMP'
        ].join(',\n          ')}
        WHERE post_id = :post_id AND author_id = :user_id AND is_deleted = 0
        `,
        {...binds, user_id: auth.userId},
        false
      );
      if (changed === 0) v2NotFound('帖子不存在');
    }

    // 以下关联附表均在显式传入对应字段时执行全量替换
    if (payload.media_ids !== undefined) {
      await v2AttachPostMedia(
        connection,
        postId,
        auth.userId,
        payload.media_ids,
        visibility,
        true
      );
    }

    if (payload.tag_names !== undefined) {
      await v2Execute(
        connection,
        `
        DELETE FROM n_post_tags
        WHERE post_id = :post_id
        `,
        { post_id: postId },
        false
      );
      await v2AttachPostTags(
        connection,
        postId,
        payload.tag_names,
        false
      );
    }

    if (payload.mention_user_ids !== undefined) {
      await v2Execute(
        connection,
        `
        DELETE FROM n_post_mentions
        WHERE post_id = :post_id
        `,
        { post_id: postId },
        false
      );
      await v2AttachPostMentions(
        connection,
        postId,
        payload.mention_user_ids,
        false
      );
    }
    if (payload.markdown !== undefined) await updatePostMarkdown(connection, postId, payload.markdown);
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); }
    catch { throw new Error('Post update rollback failed'); }
    throw error;
  }

  return v2Ok(
    await v2RequirePostById(
      connection,
      auth.userId,
      postId
    ),
    'post updated'
  );
}

/**
 * 校验并绑定帖子媒体附件（去重后上限 4 个），运行在调用方既有事务内。
 * 安全与并发设计：按 `media_id` 升序对 `n_media_assets` 加 `FOR UPDATE` 行锁防止多帖并发引用同一媒体导致死锁，
 * 随后经 `canBindMedia` 校验私有媒体作用域（仅非 `public` 帖子可绑定 `private/post/` 对象）；
 * 当 `replaceExisting = true` 时先清旧关联，再按前端顺序写入 `sort_order`。
 */
async function v2AttachPostMedia(
  connection: oracledb.Connection,
  postId: number,
  userId: number,
  mediaIds: number[],
  visibility: string,
  replaceExisting = false
): Promise<number> {
  const unusableMessage = replaceExisting ? '附件不存在或无权使用' : '媒体不存在或不可用';
  const selected = [...new Set(mediaIds)].slice(0, 4);
  // 公开帖 target 置为 null，使 canBindMedia 拒绝任何 private/ 命名空间下的私有媒体
  const target = ['private', 'followers', 'mentioned'].includes(visibility)
    ? { scope: 'post' as const, postId }
    : null;
  // 按升序加锁所有待绑定媒体行，消除多事务交叉锁定造成的死锁
  for (const mediaId of [...selected].sort((a, b) => a - b)) {
    const row = await v2One(connection, `
      SELECT media_id, storage_key FROM n_media_assets
      WHERE media_id = :media_id AND owner_user_id = :user_id
        AND status IN ('uploaded', 'processing', 'ready')
      FOR UPDATE
    `, { media_id: mediaId, user_id: userId });
    if (!row || !await canBindMedia(connection, mediaId, row.STORAGE_KEY, target)) v2BadRequest(unusableMessage);
  }
  if (replaceExisting) {
    await v2Execute(connection, 'DELETE FROM n_post_media WHERE post_id = :post_id', { post_id: postId }, false);
  }
  // 按原始提交顺序落库 sort_order（1-based）
  for (const [index, mediaId] of selected.entries()) {
    const changed = await v2Execute(
      connection,
      `
      INSERT INTO n_post_media (post_id, media_id, sort_order)
      SELECT :post_id, media_id, :sort_order
      FROM n_media_assets
      WHERE media_id = :media_id
        AND owner_user_id = :user_id
        AND status IN ('uploaded', 'processing', 'ready')
      `,
      {
        post_id: postId,
        media_id: mediaId,
        user_id: userId,
        sort_order: index + 1
      },
      false
    );
    if (changed !== 1) v2BadRequest(unusableMessage);
  }
  return selected.length;
}

/**
 * 为帖子幂等绑定话题标签（去除前导 `#`、去重且上限 20 个）：
 * 先按小写名称 `MERGE` 补建缺失话题，再以 `NOT EXISTS` 写入 `n_post_tags`。
 */
async function v2AttachPostTags(
  connection: oracledb.Connection,
  postId: number,
  tagNames: string[],
  autoCommit = true
): Promise<void> {
  const uniqueTags = [
    ...new Set(
      tagNames
        .map(tag => tag.replace(/^#/, '').trim())
        .filter(Boolean)
    )
  ].slice(0, 20);
  for (const tag of uniqueTags) {
    await v2Execute(
      connection,
      `
      MERGE INTO n_tags t
      USING (
        SELECT :name AS name, LOWER(:name) AS name_lower
        FROM dual
      ) src
      ON (t.name_lower = src.name_lower)
      WHEN NOT MATCHED THEN
        INSERT (tag_id, name, name_lower)
        VALUES (seq_tag_id.NEXTVAL, src.name, src.name_lower)
      `,
      { name: tag },
      autoCommit
    );
    await v2Execute(
      connection,
      `
      INSERT INTO n_post_tags (post_id, tag_id)
      SELECT :post_id, tag_id
      FROM n_tags
      WHERE name_lower = LOWER(:name)
        AND NOT EXISTS (
          SELECT 1
          FROM n_post_tags
          WHERE post_id = :post_id
            AND tag_id = n_tags.tag_id
        )
      `,
      { post_id: postId, name: tag },
      autoCommit
    );
  }
}

/** 为帖子幂等绑定 @提及用户列表（去重上限 50 人，自动忽略不存在的用户 ID）。 */
async function v2AttachPostMentions(
  connection: oracledb.Connection,
  postId: number,
  userIds: number[],
  autoCommit = true
): Promise<void> {
  for (const userId of [...new Set(userIds)].slice(0, 50)) {
    await v2Execute(
      connection,
      `
      INSERT INTO n_post_mentions (post_id, mentioned_user_id)
      SELECT :post_id, user_id
      FROM n_users
      WHERE user_id = :user_id
        AND NOT EXISTS (
          SELECT 1
          FROM n_post_mentions
          WHERE post_id = :post_id
            AND mentioned_user_id = :user_id
        )
      `,
      { post_id: postId, user_id: userId },
      autoCommit
    );
  }
}

/**
 * 发帖事务提交后的通知派发器：
 * 按帖子类型向原帖作者发送回复（`reply`）、转发（`repost`）或引用（`quote`）通知，
 * 并向所有去重后的 `@提及` 用户逐一派发 `mention` 通知。
 */
export async function v2NotifyPostCreated(
  connection: oracledb.Connection,
  actorId: number,
  postId: number,
  postType: string,
  payload: V2CreatePostPayload
): Promise<void> {
  const actorName = await v2UserDisplayName(connection, actorId);

  if (postType === 'reply') {
    const targetUserId = await v2PostAuthorId(
      connection,
      payload.reply_to_post_id
    );
    const sourcePostId = payload.reply_to_post_id ?? null;
    if (targetUserId) {
      await v2CreateNotification(connection, {
        userId: targetUserId,
        actorId,
        type: 'comment',
        title: `${actorName} 回复了你的推文`,
        message: '你的推文收到了一条新回复。',
        resourceType: 'post',
        resourceId: postId,
        metadata: {
          source_post_id: sourcePostId,
          target_post_id: sourcePostId,
          action_post_id: postId,
          post_excerpt: await v2PostExcerpt(
            connection,
            sourcePostId
          ),
          reply_excerpt: payload.content
            ? v2NotificationExcerpt(payload.content)
            : null,
          event: 'post_reply'
        }
      });
    }
  }

  if (postType === 'repost') {
    const targetUserId = await v2PostAuthorId(
      connection,
      payload.repost_of_post_id
    );
    const sourcePostId = payload.repost_of_post_id ?? null;
    if (targetUserId) {
      await v2CreateNotification(connection, {
        userId: targetUserId,
        actorId,
        type: 'retweet',
        title: `${actorName} 转发了你的推文`,
        message: '你的推文被转发了。',
        resourceType: 'post',
        resourceId: postId,
        metadata: {
          source_post_id: sourcePostId,
          target_post_id: sourcePostId,
          action_post_id: postId,
          post_excerpt: await v2PostExcerpt(
            connection,
            sourcePostId
          ),
          retweet_excerpt: payload.content
            ? v2NotificationExcerpt(payload.content)
            : null,
          event: 'post_repost'
        }
      });
    }
  }

  if (postType === 'quote') {
    const targetUserId = await v2PostAuthorId(
      connection,
      payload.quoted_post_id
    );
    const sourcePostId = payload.quoted_post_id ?? null;
    if (targetUserId) {
      await v2CreateNotification(connection, {
        userId: targetUserId,
        actorId,
        type: 'retweet',
        title: `${actorName} 引用了你的推文`,
        message: '你的推文被引用了。',
        resourceType: 'post',
        resourceId: postId,
        metadata: {
          source_post_id: sourcePostId,
          target_post_id: sourcePostId,
          action_post_id: postId,
          post_excerpt: await v2PostExcerpt(
            connection,
            sourcePostId
          ),
          quote_excerpt: payload.content
            ? v2NotificationExcerpt(payload.content)
            : null,
          event: 'post_quote'
        }
      });
    }
  }

  for (const mentionedUserId of [
    ...new Set(payload.mention_user_ids ?? [])
  ]) {
    await v2CreateNotification(connection, {
      userId: mentionedUserId,
      actorId,
      type: 'mention',
      title: `${actorName} 提及了你`,
      message: '你在一条推文中被提及。',
      resourceType: 'post',
      resourceId: postId,
      metadata: {
        target_post_id: postId,
        post_excerpt: await v2PostExcerpt(connection, postId),
        event: 'post_mention'
      }
    });
  }
}

/**
 * 评论创建后的通知派发器：
 * 始终通知所属帖子作者；若存在 `parentCommentId` 且父评论作者与帖子作者不是同一人，则额外向父评论作者发送回复通知避免重复打扰。
 */
async function v2NotifyCommentCreated(
  connection: oracledb.Connection,
  actorId: number,
  postId: number,
  commentId: number,
  parentCommentId: number | null | undefined
): Promise<void> {
  const actorName = await v2UserDisplayName(connection, actorId);
  const postAuthorId = await v2PostAuthorId(connection, postId);
  const commentContext = await v2CommentNotificationContext(
    connection,
    commentId
  );
  const postExcerpt = await v2PostExcerpt(connection, postId);
  if (postAuthorId) {
    await v2CreateNotification(connection, {
      userId: postAuthorId,
      actorId,
      type: 'comment',
      title: `${actorName} 评论了你的推文`,
      message: '你的推文收到了一条新评论。',
      resourceType: 'comment',
      resourceId: commentId,
      metadata: {
        post_id: postId,
        target_post_id: postId,
        comment_id: commentId,
        comment_excerpt: commentContext?.excerpt ?? null,
        post_excerpt: postExcerpt,
        event: 'comment_created'
      }
    });
  }

  const parentAuthorId = await v2CommentAuthorId(
    connection,
    parentCommentId
  );
  if (parentAuthorId && parentAuthorId !== postAuthorId) {
    const parentContext = await v2CommentNotificationContext(
      connection,
      parentCommentId
    );
    await v2CreateNotification(connection, {
      userId: parentAuthorId,
      actorId,
      type: 'comment',
      title: `${actorName} 回复了你的评论`,
      message: '你的评论收到了一条新回复。',
      resourceType: 'comment',
      resourceId: commentId,
      metadata: {
        post_id: postId,
        target_post_id: postId,
        comment_id: commentId,
        parent_comment_id: parentCommentId ?? null,
        comment_excerpt: commentContext?.excerpt ?? null,
        parent_comment_excerpt: parentContext?.excerpt ?? null,
        post_excerpt: postExcerpt,
        event: 'comment_reply'
      }
    });
  }
}

/** 帖子点赞通知派发器：将点赞事件与帖子摘要推送给帖子作者。 */
async function v2NotifyPostLiked(
  connection: oracledb.Connection,
  actorId: number,
  postId: number
): Promise<void> {
  const postAuthorId = await v2PostAuthorId(connection, postId);
  if (!postAuthorId) return;

  const actorName = await v2UserDisplayName(connection, actorId);
  await v2CreateNotification(connection, {
    userId: postAuthorId,
    actorId,
    type: 'like',
    title: `${actorName} 赞了你的推文`,
    message: '你的推文收到了一次点赞。',
    resourceType: 'post',
    resourceId: postId,
    metadata: {
      target_post_id: postId,
      post_excerpt: await v2PostExcerpt(connection, postId),
      event: 'post_like'
    }
  });
}

// 评论可见性公共 SQL 作用域：要求评论与所属帖子均未删除、双方作者活跃、查看者具备帖子可见权限，且与评论作者无双向拉黑
const v2VisibleCommentScope = `
  FROM n_comments c
  JOIN n_posts p ON p.post_id = c.post_id
  JOIN n_users post_author ON post_author.user_id = p.author_id AND post_author.is_active = 1
  JOIN n_users comment_author ON comment_author.user_id = c.user_id AND comment_author.is_active = 1
  WHERE c.is_deleted = 0 AND p.is_deleted = 0
    AND fn_can_view_post(:viewer_id, c.post_id) = 1
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = c.user_id)
         OR (b.target_user_id = :viewer_id AND b.user_id = c.user_id)
    )`;
// 单条评论可见性作用域（用于评论点赞与点赞通知校验）
const v2CommentLikeScope = `${v2VisibleCommentScope} AND c.comment_id = :comment_id`;
// 回复目标父评论可见性作用域（额外限定父评论必须属于当前帖子）
const v2ReplyParentScope = `${v2VisibleCommentScope}
  AND c.post_id = :post_id AND c.comment_id = :parent_comment_id`;

/** 评论点赞通知派发器：仅在目标评论对点赞者仍可见时查询摘要并发送点赞通知。 */
async function v2NotifyCommentLiked(
  connection: oracledb.Connection,
  actorId: number,
  commentId: number
): Promise<void> {
  const row = await v2One(
    connection,
    `SELECT c.user_id, c.post_id, DBMS_LOB.SUBSTR(c.content, 4000, 1) AS content
     ${v2CommentLikeScope}`,
    { comment_id: commentId, viewer_id: actorId }
  );
  if (!row) return;
  const postId = v2Number(row.POST_ID);
  const content = v2String(row.CONTENT);

  const actorName = await v2UserDisplayName(connection, actorId);
  await v2CreateNotification(connection, {
    userId: v2Number(row.USER_ID),
    actorId,
    type: 'like',
    title: `${actorName} 赞了你的评论`,
    message: '你的评论收到了一次点赞。',
    resourceType: 'comment',
    resourceId: commentId,
    metadata: {
      post_id: postId,
      target_post_id: postId,
      comment_id: commentId,
      comment_excerpt: content ? v2NotificationExcerpt(content) : null,
      post_excerpt: await v2PostExcerpt(
        connection,
        postId
      ),
      event: 'comment_like'
    }
  });
}

/** 获取单条帖子详情（支持游客/登录态可见性过滤），并在读取成功后递增 `n_post_stats.views_count`。 */
export async function v2GetPost(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number
): Promise<V2Response<V2Post>> {
  const auth = v2OptionalAuth(event);
  const post = await v2RequirePostById(
    connection,
    auth?.userId ?? null,
    postId
  );
  await v2Execute(
    connection,
    `
    UPDATE n_post_stats
    SET views_count = views_count + 1,
        updated_at = CURRENT_TIMESTAMP
    WHERE post_id = :post_id
    `,
    { post_id: postId }
  );
  return v2Ok(post);
}

/** 软删除帖子：校验存在性与本人归属后，以 `author_id` 与 `is_deleted = 0` 条件幂等置 `is_deleted = 1`。 */
export async function v2DeletePost(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number
): Promise<V2Response<null>> {
  const auth = v2Auth(event);
  const row = await v2One(
    connection,
    `
    SELECT author_id, is_deleted
    FROM n_posts
    WHERE post_id = :post_id
    `,
    { post_id: postId }
  );
  if (!row || v2Boolean(row.IS_DELETED))
    v2NotFound('帖子不存在');
  if (v2Number(row.AUTHOR_ID) !== auth.userId) {
    v2Unprocessable('只能删除自己的帖子');
  }
  const changed = await v2Execute(
    connection,
    `
    UPDATE n_posts
    SET is_deleted = 1
    WHERE post_id = :post_id
      AND author_id = :user_id
      AND is_deleted = 0
    `,
    { post_id: postId, user_id: auth.userId }
  );
  if (changed === 0) v2NotFound('帖子不存在');
  return v2Null('post deleted');
}

/** 快捷转发接口：以 `repost_of_post_id = postId` 构造转发载荷并复用统一发帖事务流程。 */
export async function v2CreateRetweet(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number
): Promise<V2Response<V2Post>> {
  const body = await v2Body(event);
  return await v2CreatePostFromPayload(event, connection, {
    content: v2String(body.content),
    visibility: v2PostVisibility(
      v2String(body.visibility, 'public')
    ) as V2CreatePostPayload['visibility'],
    repost_of_post_id: postId,
    reply_to_post_id: null,
    quoted_post_id: null
  });
}

/**
 * 幂等执行帖子点赞或取消点赞，并返回最新点赞总数。
 * 并发防越权策略：操作前校验互动可见性，SQL 内再次断言 `fn_can_view_post`，
 * 若受影响行数为 0 则二次复查可见性以区分“已处于目标态（幂等成功）”与“并发删帖/收回权限”。
 */
export async function v2LikePost(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number,
  liked: boolean
): Promise<V2Response<V2LikePostData>> {
  const auth = v2Auth(event);
  await v2RequireInteractionVisibility(connection, auth.userId, postId);
  let inserted = 0;
  if (liked) {
    inserted = await v2Execute(
      connection,
      `
      INSERT INTO n_post_likes (post_id, user_id)
      SELECT :post_id, :user_id
      FROM dual
      WHERE fn_can_view_post(:user_id, :post_id) = 1
      AND NOT EXISTS (
        SELECT 1
        FROM n_post_likes
        WHERE post_id = :post_id
          AND user_id = :user_id
      )
      `,
      { post_id: postId, user_id: auth.userId }
    );
  } else {
    inserted = await v2Execute(
      connection,
      `
      DELETE FROM n_post_likes
      WHERE post_id = :post_id
        AND user_id = :user_id
        AND fn_can_view_post(:user_id, :post_id) = 1
      `,
      { post_id: postId, user_id: auth.userId }
    );
  }
  // 影响 0 行可能是重复点赞/重复取消，也可能是并发窗口内帖子变为不可见，需复查可见性
  if (inserted === 0) await v2RequireInteractionVisibility(connection, auth.userId, postId);
  const row = await v2One(
    connection,
    `
    SELECT likes_count
    FROM n_post_stats
    WHERE post_id = :post_id
    `,
    { post_id: postId }
  );
  // 仅当本次确实新增了点赞记录时触发通知，避免重复点赞刷屏
  if (liked && inserted > 0) {
    await v2NotifyPostLiked(connection, auth.userId, postId);
  }
  return v2Ok({
    post_id: postId,
    is_liked: liked,
    likes_count: v2Number(row?.LIKES_COUNT)
  });
}

/**
 * 幂等执行帖子收藏或取消收藏；同样采用“前置可见性检查 + SQL 内条件保护 + 0 行二次复核”防 TOCTOU。
 */
export async function v2BookmarkPost(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number,
  bookmarked: boolean
): Promise<V2Response<V2BookmarkPostData>> {
  const auth = v2Auth(event);
  await v2RequireInteractionVisibility(connection, auth.userId, postId);
  let changed = 0;
  if (bookmarked) {
    changed = await v2Execute(
      connection,
      `
      INSERT INTO n_post_bookmarks (post_id, user_id)
      SELECT :post_id, :user_id
      FROM dual
      WHERE fn_can_view_post(:user_id, :post_id) = 1
      AND NOT EXISTS (
        SELECT 1
        FROM n_post_bookmarks
        WHERE post_id = :post_id
          AND user_id = :user_id
      )
      `,
      { post_id: postId, user_id: auth.userId }
    );
  } else {
    changed = await v2Execute(
      connection,
      `
      DELETE FROM n_post_bookmarks
      WHERE post_id = :post_id
        AND user_id = :user_id
        AND fn_can_view_post(:user_id, :post_id) = 1
      `,
      { post_id: postId, user_id: auth.userId }
    );
  }
  if (changed === 0) await v2RequireInteractionVisibility(connection, auth.userId, postId);
  return v2Ok({
    post_id: postId,
    is_bookmarked: bookmarked
  });
}

/**
 * 查询指定帖子的可见评论列表；支持传入可选 `comment_id` 精确定位单条评论，
 * 否则按 `newest` / `oldest` / `popular` 分页返回，自动过滤已删评论及双向拉黑用户。
 */
export async function v2ListComments(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number
): Promise<V2Response<V2Comment[]>> {
  const auth = v2Auth(event);
  const rawCommentId = getQuery(event).comment_id;
  let commentId: number | undefined;
  // 若携带单条评论定位参数，严格校验为 1~16 位无前导零正安全整数
  if (rawCommentId !== undefined) {
    if (typeof rawCommentId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(rawCommentId) ||
        rawCommentId.trim() !== rawCommentId || !Number.isSafeInteger(Number(rawCommentId))) {
      v2BadRequest('comment_id 参数错误');
    }
    commentId = Number(rawCommentId);
  }
  await v2RequireInteractionVisibility(connection, auth.userId, postId);
  // 精确定位单条评论时固定单条窗口并跳过全量总数统计
  const page = commentId === undefined ? v2Page(event) : {page:1,page_size:1,start:1,end:1};
  const sort = v2QueryString(event, 'sort', 'newest');
  const order =
    sort === 'oldest'
      ? 'ORDER BY c.created_at ASC'
      : sort === 'popular'
        ? 'ORDER BY c.likes_count DESC, c.created_at DESC'
        : 'ORDER BY c.created_at DESC';
  const total = commentId === undefined ? await v2CommentCount(connection, postId, auth.userId) : null;
  const rows = await v2Rows(
    connection,
    `
    SELECT *
    FROM (
      SELECT
        c.comment_id,
        c.post_id,
        c.user_id,
        c.parent_comment_id,
        c.root_comment_id,
        DBMS_LOB.SUBSTR(c.content, 4000, 1) AS content,
        c.created_at,
        c.updated_at,
        c.likes_count,
        c.replies_count,
        CASE WHEN EXISTS (
          SELECT 1
          FROM n_comment_likes cl
          WHERE cl.comment_id = c.comment_id
            AND cl.user_id = :viewer_id
        ) THEN 1 ELSE 0 END AS is_liked,
        ROW_NUMBER() OVER (${order}) AS rn
      ${v2VisiblePostCommentScope}
        ${commentId === undefined ? '' : 'AND c.comment_id = :comment_id'}
    )
    WHERE rn BETWEEN :start_row AND :end_row
    `,
    {
      viewer_id: auth.userId,
      post_id: postId,
      ...(commentId === undefined ? {} : {comment_id: commentId}),
      start_row: page.start,
      end_row: page.end
    }
  );
  const comments = await Promise.all(
    rows.map(row =>
      v2MapComment(connection, auth.userId, row)
    )
  );
  return v2Ok(
    comments,
    'success',
    v2PageMeta(page.page, page.page_size, total ?? comments.length)
  );
}

/**
 * 为指定帖子发表顶层评论或回复已有父评论。
 * 核心逻辑：校验可选 `parent_comment_id` 并继承其 `root_comment_id`（顶层评论以自身 `commentId` 为根）；
 * 写入前执行发布封禁校验，并在 `INSERT...SELECT` 的 `WHERE` 条件中原子复核帖子与父评论仍未删除且对当前用户可见。
 */
export async function v2CreateComment(
  event: H3Event,
  connection: oracledb.Connection,
  postId: number
): Promise<V2Response<V2Comment>> {
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const parentValue = body.parent_comment_id;
  let parentId: number | null = null;
  if (parentValue !== undefined && parentValue !== null && parentValue !== '') {
    if (typeof parentValue !== 'number' &&
        !(typeof parentValue === 'string' && /^[1-9][0-9]*$/.test(parentValue))) {
      v2BadRequest('parent_comment_id 参数错误');
    }
    parentId = Number(parentValue);
    if (!Number.isSafeInteger(parentId) || parentId <= 0) v2BadRequest('parent_comment_id 参数错误');
  }
  const payload: V2CreateCommentPayload = {
    content: v2RequiredString(body, 'content'),
    parent_comment_id: parentId
  };
  await v2RequireInteractionVisibility(connection, auth.userId, postId);
  const commentId = await v2NextId(
    connection,
    'seq_comment_id'
  );
  // 若为回复评论，校验父评论属于本帖、可见且无双向拉黑，并沿用其 root_comment_id 归并到同一楼层树
  let rootCommentId: number | null = null;
  if (payload.parent_comment_id) {
    const parent = await v2One(
      connection,
      `
      SELECT NVL(c.root_comment_id, c.comment_id) AS root_comment_id
      ${v2ReplyParentScope}
      `,
      {
        parent_comment_id: payload.parent_comment_id,
        post_id: postId,
        viewer_id: auth.userId
      }
    );
    if (!parent) v2NotFound('父评论不存在');
    rootCommentId = v2Number(parent.ROOT_COMMENT_ID);
  }

  let inserted: number;
  try {
    await requirePublishAccess(connection,auth.userId);
    // 在单条 INSERT...SELECT 中原子复查帖子和父评论可见性，防止并发删帖/删父评/拉黑导致脏写入
    inserted = await v2Execute(
      connection,
      `
      INSERT INTO n_comments (
        comment_id,
        post_id,
        user_id,
        parent_comment_id,
        root_comment_id,
        content
      ) SELECT
        :comment_id,
        :post_id,
        :viewer_id,
        :parent_comment_id,
        :root_comment_id,
        :content
      FROM dual
      WHERE fn_can_view_post(:viewer_id, :post_id) = 1
        AND EXISTS (
          SELECT 1 FROM n_posts p
          WHERE p.post_id = :post_id AND p.is_deleted = 0
        )
        AND (:parent_comment_id IS NULL OR EXISTS (
          SELECT 1 ${v2ReplyParentScope}
        ))
      `,
      {
        comment_id: commentId,
        post_id: postId,
        viewer_id: auth.userId,
        parent_comment_id: payload.parent_comment_id ?? null,
        root_comment_id: rootCommentId ?? commentId,
        content: payload.content
      }
    );
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  // 影响 0 行时先复查帖子互动权限，再精确区分父评论失效与帖子不存在
  if (inserted === 0) {
    await v2RequireInteractionVisibility(connection, auth.userId, postId);
    if (parentId !== null) v2NotFound('父评论不存在');
    v2NotFound('帖子不存在');
  }

  const row = await v2One(
    connection,
    `
    SELECT
      c.comment_id,
      c.post_id,
      c.user_id,
      c.parent_comment_id,
      c.root_comment_id,
      DBMS_LOB.SUBSTR(c.content, 4000, 1) AS content,
      c.created_at,
      c.updated_at,
      c.likes_count,
      c.replies_count,
      0 AS is_liked
    FROM v_post_comment_list_item c
    WHERE c.comment_id = :comment_id
      AND c.post_id = :post_id
      AND c.user_id = :viewer_id
      AND fn_can_view_post(:viewer_id, c.post_id) = 1
    `,
    { comment_id: commentId, post_id: postId, viewer_id: auth.userId }
  );
  if (!row) v2NotFound('评论不存在');
  await v2NotifyCommentCreated(
    connection,
    auth.userId,
    postId,
    commentId,
    payload.parent_comment_id
  );
  return v2Ok(
    await v2MapComment(connection, auth.userId, row),
    'comment created'
  );
}

/** 软删除自己的评论：同时校验评论、所属帖子均未删除且对本人可见，禁止越权删除他人评论。 */
export async function v2DeleteComment(
  event: H3Event,
  connection: oracledb.Connection,
  commentId: number
): Promise<V2Response<null>> {
  const auth = v2Auth(event);
  const row = await v2One(
    connection,
    `
    SELECT c.user_id
    FROM n_comments c
    JOIN n_posts p ON p.post_id = c.post_id
    WHERE c.comment_id = :comment_id AND c.is_deleted = 0
      AND p.is_deleted = 0 AND fn_can_view_post(:viewer_id, c.post_id) = 1
    `,
    { comment_id: commentId, viewer_id: auth.userId }
  );
  if (!row) v2NotFound('评论不存在');
  if (v2Number(row.USER_ID) !== auth.userId) {
    v2Unprocessable('只能删除自己的评论');
  }
  const changed = await v2Execute(
    connection,
    `
    UPDATE n_comments c
    SET is_deleted = 1
    WHERE c.comment_id = :comment_id AND c.user_id = :user_id AND c.is_deleted = 0
      AND fn_can_view_post(:user_id, c.post_id) = 1
      AND EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id = c.post_id AND p.is_deleted = 0)
    `,
    { comment_id: commentId, user_id: auth.userId }
  );
  if (changed === 0) v2NotFound('评论不存在');
  return v2Null('comment deleted');
}

/**
 * 幂等执行评论点赞或取消点赞，并返回最新评论点赞数。
 * 全程复用 `v2CommentLikeScope` 过滤已删/不可见/双向拉黑评论；实际新增点赞时派发评论点赞通知。
 */
export async function v2LikeComment(
  event: H3Event,
  connection: oracledb.Connection,
  commentId: number,
  liked: boolean
): Promise<V2Response<V2LikeCommentData>> {
  const auth = v2Auth(event);
  const binds = { comment_id: commentId, viewer_id: auth.userId };
  const visibleComment = async () => v2One(
    connection, `SELECT c.comment_id ${v2CommentLikeScope}`, binds
  );
  if (!(await visibleComment())) v2NotFound('评论不存在');
  let inserted = 0;
  let changed = 0;
  if (liked) {
    inserted = await v2Execute(
      connection,
      `
      INSERT INTO n_comment_likes (comment_id, user_id)
      SELECT :comment_id, :viewer_id
      FROM dual
      WHERE EXISTS (SELECT 1 ${v2CommentLikeScope})
      AND NOT EXISTS (
        SELECT 1
        FROM n_comment_likes
        WHERE comment_id = :comment_id
          AND user_id = :viewer_id
      )
      `,
      binds
    );
    changed = inserted;
  } else {
    changed = await v2Execute(
      connection,
      `
      DELETE FROM n_comment_likes
      WHERE comment_id = :comment_id
        AND user_id = :viewer_id
        AND EXISTS (SELECT 1 ${v2CommentLikeScope})
      `,
      binds
    );
  }
  if (changed === 0 && !(await visibleComment())) v2NotFound('评论不存在');
  const row = await v2One(
    connection,
    `
    SELECT c.comment_id,
      NVL((SELECT s.likes_count FROM n_comment_stats s WHERE s.comment_id = c.comment_id), 0) AS likes_count
    ${v2CommentLikeScope}
    `,
    binds
  );
  if (!row) v2NotFound('评论不存在');
  if (liked && inserted > 0) {
    await v2NotifyCommentLiked(
      connection,
      auth.userId,
      commentId
    );
  }
  return v2Ok({
    comment_id: commentId,
    is_liked: liked,
    likes_count: v2Number(row?.LIKES_COUNT)
  });
}

/**
 * 搜索话题标签或获取热门话题列表（`trendingOnly = true`）。
 * 使用 CTE `ranked_tags` 配合 `LEFT JOIN` 单语句返回总条数与分页切片，按热度、使用次数与更新时间降序排列。
 */
export async function v2SearchTags(
  event: H3Event,
  connection: oracledb.Connection,
  trendingOnly = false
): Promise<V2Response<V2TagItem[]>> {
  v2Auth(event);
  const page = v2Page(event);
  const q = v2QueryString(event, 'q').trim().toLowerCase();
  const where = trendingOnly
    ? 'WHERE is_trending = 1'
    : 'WHERE (:q IS NULL OR name_lower LIKE :q)';
  const binds: Record<string, string | null> = trendingOnly
    ? {}
    : { q: q ? `%${q}%` : null };
  const rows = await v2Rows(
    connection,
    `
    WITH ranked_tags AS (
      SELECT tag_id, name, usage_count, trending_score, is_trending, updated_at,
        ROW_NUMBER() OVER (
          ORDER BY trending_score DESC, usage_count DESC, updated_at DESC, tag_id DESC
        ) AS rn
      FROM n_tags
      ${where}
    )
    SELECT p.tag_id, p.name, p.usage_count, p.trending_score, p.is_trending, p.updated_at, totals.total
    FROM (SELECT COUNT(*) AS total FROM ranked_tags) totals
    LEFT JOIN ranked_tags p ON p.rn BETWEEN :start_row AND :end_row
    ORDER BY p.rn
    `,
    {
      ...binds,
      start_row: page.start,
      end_row: page.end
    }
  );
  return v2Ok(
    rows.filter(row => row.TAG_ID != null).map(row => ({
      tag_id: v2Number(row.TAG_ID),
      name: v2String(row.NAME),
      usage_count: v2Number(row.USAGE_COUNT),
      trending_score: v2Number(row.TRENDING_SCORE),
      is_trending: v2Number(row.IS_TRENDING),
      updated_at: v2DateString(row.UPDATED_AT) || ''
    })),
    'success',
    v2PageMeta(page.page, page.page_size, v2Number(rows[0]?.TOTAL))
  );
}

/**
 * 聚合计算指定话题的统计概览（仅纳入未删除且对当前查看者可见的帖子）：
 * 返回帖子总数、参与作者数、总浏览量、总点赞数与平均互动分。
 */
export async function v2TagAnalytics(
  event: H3Event,
  connection: oracledb.Connection,
  tagName: string
): Promise<V2Response<V2TagAnalytics>> {
  const auth = v2Auth(event);
  const row = await v2One(
    connection,
    `
    SELECT t.name,
      COUNT(DISTINCT p.post_id) AS total_posts,
      COUNT(DISTINCT p.author_id) AS total_authors,
      NVL(SUM(ps.views_count), 0) AS total_views,
      NVL(SUM(ps.likes_count), 0) AS total_likes,
      NVL(ROUND(AVG(ps.engagement_score), 2), 0) AS avg_engagement_score
    FROM n_tags t
    LEFT JOIN n_post_tags pt ON pt.tag_id = t.tag_id
    LEFT JOIN n_posts p ON p.post_id = pt.post_id
      AND p.is_deleted = 0 AND fn_can_view_post(:viewer_id, p.post_id) = 1
    LEFT JOIN n_post_stats ps ON ps.post_id = p.post_id
    WHERE t.name_lower = LOWER(:name)
    GROUP BY t.tag_id, t.name
    `,
    { name: tagName, viewer_id: auth.userId }
  );
  if (!row) v2NotFound('话题不存在');
  return v2Ok({
    name: v2String(row.NAME),
    total_posts: v2Number(row.TOTAL_POSTS),
    total_authors: v2Number(row.TOTAL_AUTHORS),
    total_views: v2Number(row.TOTAL_VIEWS),
    total_likes: v2Number(row.TOTAL_LIKES),
    engagement_score: v2Number(row.AVG_ENGAGEMENT_SCORE)
  });
}

/** 从路径参数解析并校验必填正整数 `post_id`。 */
export function v2NullablePostIdFromPath(
  value: string
): number {
  return v2RequiredNumber(value, 'post_id');
}
