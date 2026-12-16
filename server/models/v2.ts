// API v2 核心领域模型查询与 DTO 映射层。
// 职责：封装用户资料（公开/本人及在线状态）、媒体资产（含私密访问隔离与分片预览变体）、
// 帖子（聚合投票、Markdown、媒体、标签、提及与互动状态）、评论、通知和群组的 Oracle 查询与统一结构转换。
import { requireFeatureSchema } from '~/server/database/readiness';
import { readPostPoll } from '~/server/services/v2/post-polls';
import { readPostMarkdown } from '~/server/services/v2/post-markdown';
import type oracledb from 'oracledb';
import {
  v2Boolean,
  v2Count,
  v2DateString,
  v2JsonValue,
  v2NotFound,
  v2Number,
  v2One,
  v2Rows,
  v2String,
  v2StringOrNull,
  type V2DbRecord
} from '~/server/utils/v2';
import {
  normalizeAvatarPublicUrl,
  buildPublicUrlForKey,
  managedPublicUrlToStorageKey,
  normalizeNullableStoragePublicUrl,
  normalizeStoragePublicUrl
} from '~/server/storage';

// 将数据库函数 fn_get_user_relationship 返回的关系枚举展开为前端布尔标记集合。
function v2RelationObject(relation: string): V2Relationship {
  return {
    is_self: relation === 'self',
    is_following: ['following', 'mutual_follow'].includes(
      relation
    ),
    is_blocked: relation === 'blocked_by',
    is_blocking: relation === 'blocking',
    relation
  };
}

// 将在线状态字段收窄为受支持的枚举值，未知或空值统一回退为 offline。
function v2OnlineStatus(value: unknown): 'online' | 'offline' | 'hidden' {
  if (value === 'online' || value === 'hidden') {
    return value;
  }
  return 'offline';
}

// 断言 n_media_assets.description 等媒体扩展列已就绪，供查询媒体资产前调用。
export async function v2EnsureMediaDescriptionColumn(
  connection: oracledb.Connection
): Promise<void> {
  await requireFeatureSchema(connection, 'media');
}

// 将公开用户视图行映射为 V2PublicUser；若用户隐藏在线状态则同时屏蔽 last_seen_at。
export function v2MapPublicUser(row: V2DbRecord): V2PublicUser {
  return {
    user_id: v2Number(row.USER_ID),
    username: v2String(row.USERNAME),
    display_name: v2String(row.DISPLAY_NAME),
    avatar_url: normalizeAvatarPublicUrl(
      v2StringOrNull(row.AVATAR_URL)
    ),
    bio: v2String(row.BIO),
    location: v2String(row.LOCATION),
    website: v2String(row.WEBSITE),
    is_verified: v2Number(row.IS_VERIFIED),
    followers_count: v2Number(row.FOLLOWERS_COUNT),
    following_count: v2Number(row.FOLLOWING_COUNT),
    posts_count: v2Number(row.POSTS_COUNT),
    likes_count: v2Number(row.LIKES_COUNT),
    relationship: v2RelationObject(v2String(row.RELATION, 'none')),
    online_status: v2OnlineStatus(row.ONLINE_STATUS),
    last_seen_at:
      v2OnlineStatus(row.ONLINE_STATUS) === 'hidden'
        ? null
        : v2DateString(row.LAST_SEEN_AT)
  };
}

// 在公开用户 DTO 基础上附加邮箱、手机号、生日、账号状态等仅本人可见的私密字段。
export function v2MapSelfUser(row: V2DbRecord): V2SelfUser {
  return {
    ...v2MapPublicUser(row),
    email: v2String(row.EMAIL),
    phone: v2String(row.PHONE),
    birth_date: v2StringOrNull(row.BIRTH_DATE),
    email_verified_at: v2DateString(row.EMAIL_VERIFIED_AT),
    is_active: v2Number(row.IS_ACTIVE),
    status: v2String(row.STATUS),
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || ''
  };
}

// 按用户 ID 查询活跃公开资料，结合 n_user_settings.show_online_status 与 90 秒内活跃会话计算在线状态及观察者关系。
export async function v2GetPublicUser(
  connection: oracledb.Connection,
  viewerId: number | null,
  userId: number
): Promise<V2PublicUser | null> {
  const row = await v2One(
    connection,
    `
    SELECT
      u.user_id,
      u.username,
      u.avatar_url,
      u.display_name,
      u.bio,
      u.location,
      u.website,
      u.is_verified,
      u.followers_count,
      u.following_count,
      u.posts_count,
      u.likes_count,
      CASE
        WHEN NVL(us.show_online_status, 1) = 0 THEN 'hidden'
        WHEN EXISTS (
          SELECT 1
          FROM n_auth_sessions s
          WHERE s.user_id = u.user_id
            AND s.revoked_at IS NULL
            AND s.last_accessed_at >= CURRENT_TIMESTAMP - NUMTODSINTERVAL(90, 'SECOND')
        ) THEN 'online'
        ELSE 'offline'
      END AS online_status,
      CASE
        WHEN NVL(us.show_online_status, 1) = 0 THEN NULL
        ELSE (
          SELECT MAX(s.last_accessed_at)
          FROM n_auth_sessions s
          WHERE s.user_id = u.user_id
            AND s.revoked_at IS NULL
        )
      END AS last_seen_at,
      fn_get_user_relationship(:viewer_id, u.user_id) AS relation
    FROM v_user_profile_public u
    LEFT JOIN n_user_settings us ON us.user_id = u.user_id
    WHERE u.user_id = :user_id
      AND u.is_active = 1
    `,
    { viewer_id: viewerId, user_id: userId }
  );
  return row ? v2MapPublicUser(row) : null;
}

// 获取公开用户资料，不存在或未激活时直接抛出 404 错误。
export async function v2RequirePublicUser(
  connection: oracledb.Connection,
  viewerId: number | null,
  userId: number
): Promise<V2PublicUser> {
  const user = await v2GetPublicUser(
    connection,
    viewerId,
    userId
  );
  if (!user) v2NotFound('用户不存在');
  return user;
}

// 查询当前登录用户自身的完整资料视图（固定标记在线状态为 online）。
export async function v2GetSelfUser(
  connection: oracledb.Connection,
  userId: number
): Promise<V2SelfUser | null> {
  const row = await v2One(
    connection,
    `
    SELECT
      user_id,
      email,
      username,
      avatar_url,
      display_name,
      bio,
      location,
      website,
      phone,
      TO_CHAR(birth_date, 'YYYY-MM-DD') AS birth_date,
      email_verified_at,
      is_verified,
      is_active,
      status,
      followers_count,
      following_count,
      posts_count,
      likes_count,
      bookmarks_count,
      comments_count,
      'online' AS online_status,
      (
        SELECT MAX(s.last_accessed_at)
        FROM n_auth_sessions s
        WHERE s.user_id = u.user_id
          AND s.revoked_at IS NULL
      ) AS last_seen_at,
      created_at,
      updated_at,
      fn_get_user_relationship(:viewer_id, u.user_id) AS relation
    FROM v_user_profile_self u
    WHERE u.user_id = :user_id
    `,
    { viewer_id: userId, user_id: userId }
  );
  return row ? v2MapSelfUser(row) : null;
}

// 获取当前登录用户的完整资料，不存在时抛出 404。
export async function v2RequireSelfUser(
  connection: oracledb.Connection,
  userId: number
): Promise<V2SelfUser> {
  const user = await v2GetSelfUser(connection, userId);
  if (!user) v2NotFound('用户不存在');
  return user;
}

// 按 ID 列表批量查询公开用户资料并计算相对 viewerId 的社交关系（使用命名绑定防拼接注入）。
export async function v2ListPublicUsersByIds(
  connection: oracledb.Connection,
  viewerId: number,
  userIds: number[]
): Promise<V2PublicUser[]> {
  if (userIds.length === 0) return [];
  const binds: Record<string, number> = { viewer_id: viewerId };
  const placeholders = userIds.map((id, index) => {
    const key = `id_${index}`;
    binds[key] = id;
    return `:${key}`;
  });
  const rows = await v2Rows(
    connection,
    `
    SELECT
      user_id,
      username,
      avatar_url,
      display_name,
      bio,
      location,
      website,
      is_verified,
      followers_count,
      following_count,
      posts_count,
      likes_count,
      fn_get_user_relationship(:viewer_id, user_id) AS relation
    FROM v_user_profile_public
    WHERE user_id IN (${placeholders.join(', ')})
    `,
    binds
  );
  return rows.map(v2MapPublicUser);
}

// 映射媒体资产记录：对私密作用域（chat/post）强制收敛到鉴权内容端点并隐藏缩略图直链；
// 当启用分片媒体编译宏且公开图片已生成合规归属的 thumb/medium 变体与合法 blurhash 时，附加 variants 与 blurhash。
export function v2MapMedia(row: V2DbRecord): V2MediaAsset {
  const id = v2Number(row.MEDIA_ID);
  const url = v2String(row.PUBLIC_URL);
  const privateUrl = `/api/v2/media/${id}/content`;
  const privateContent = url === privateUrl || row.ACCESS_SCOPE === 'chat' || row.ACCESS_SCOPE === 'post';
  const thumb = privateContent ? null : normalizeNullableStoragePublicUrl(v2StringOrNull(row.THUMBNAIL_URL));
  const original = privateContent ? privateUrl : normalizeStoragePublicUrl(url);
  const medium = v2StringOrNull(row.MEDIUM_STORAGE_KEY), hash = v2StringOrNull(row.BLURHASH);
  // 校验中图与缩略图存储键确实派生自同一原始 STORAGE_KEY，防止篡改或跨资产引用。
  const owned = ownedPreviewKeys(v2StringOrNull(row.STORAGE_KEY) ?? '');
  return {
    media_id: id,
    media_type: v2String(row.MEDIA_TYPE),
    file_name: v2String(row.FILE_NAME),
    public_url: original,
    ...(process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' && row.STATUS === 'ready' &&
      (row.ACCESS_SCOPE == null || row.ACCESS_SCOPE === 'public') && thumb && owned && medium === owned.medium &&
      managedPublicUrlToStorageKey(thumb) === owned.thumb && hash && /^L[0-9A-Za-z#$%*+,.:;=?@\[\]^_{|}~\-]{27}$/.test(hash)
      ? {blurhash:hash, variants:{thumb,medium:buildPublicUrlForKey(medium),original}} : {}),
    file_size: v2Number(row.FILE_SIZE),
    mime_type: v2String(row.MIME_TYPE),
    width: row.WIDTH === null ? null : v2Number(row.WIDTH),
    height: row.HEIGHT === null ? null : v2Number(row.HEIGHT),
    duration:
      row.DURATION === null ? null : v2Number(row.DURATION),
    thumbnail_url: thumb,
    alt_text: v2StringOrNull(row.ALT_TEXT),
    description: v2StringOrNull(row.DESCRIPTION),
    status: v2String(row.STATUS),
    created_at: v2DateString(row.CREATED_AT) || ''
  };
}

// 按 sort_order 顺序查询帖子关联的所有媒体资产（前置确保媒体扩展列就绪）。
export async function v2GetPostMedia(
  connection: oracledb.Connection,
  postId: number
): Promise<V2MediaAsset[]> {
  await v2EnsureMediaDescriptionColumn(connection);
  const rows = await v2Rows(
    connection,
    `
    SELECT ma.*
    FROM n_post_media pm
    JOIN n_media_assets ma ON ma.media_id = pm.media_id
    WHERE pm.post_id = :post_id
    ORDER BY pm.sort_order
    `,
    { post_id: postId }
  );
  return rows.map(v2MapMedia);
}

// 查询帖子关联的标签名列表（按标签名字典序排列）。
export async function v2GetPostTags(
  connection: oracledb.Connection,
  postId: number
): Promise<string[]> {
  const rows = await v2Rows(
    connection,
    `
    SELECT t.name
    FROM n_post_tags pt
    JOIN n_tags t ON t.tag_id = pt.tag_id
    WHERE pt.post_id = :post_id
    ORDER BY t.name
    `,
    { post_id: postId }
  );
  return rows.map(row => v2String(row.NAME));
}

// 查询帖子中 @提及 的公开用户列表并附带与当前观察者的社交关系。
export async function v2GetPostMentions(
  connection: oracledb.Connection,
  viewerId: number | null,
  postId: number
): Promise<V2PublicUser[]> {
  const rows = await v2Rows(
    connection,
    `
    SELECT
      u.user_id,
      u.username,
      u.avatar_url,
      u.display_name,
      u.bio,
      u.location,
      u.website,
      u.is_verified,
      u.followers_count,
      u.following_count,
      u.posts_count,
      u.likes_count,
      fn_get_user_relationship(:viewer_id, u.user_id) AS relation
    FROM n_post_mentions pm
    JOIN v_user_profile_public u
      ON u.user_id = pm.mentioned_user_id
    WHERE pm.post_id = :post_id
    ORDER BY u.username
    `,
    { viewer_id: viewerId, post_id: postId }
  );
  return rows.map(v2MapPublicUser);
}

// 将帖子视图行聚合装配为完整的 V2Post DTO：补充作者、投票、Markdown 原文、媒体、标签、提及与观察者交互状态。
export async function v2MapPost(
  connection: oracledb.Connection,
  viewerId: number | null,
  row: V2DbRecord
): Promise<V2Post> {
  const postId = v2Number(row.POST_ID);
  const authorId = v2Number(row.AUTHOR_ID);
  const author = await v2RequirePublicUser(
    connection,
    viewerId,
    authorId
  );
  const poll = await readPostPoll(connection, viewerId, 'post', postId, true);
  const markdown = await readPostMarkdown(connection, 'post', postId);

  return {
    ...(markdown === undefined ? {} : { markdown }),
    post_id: postId,
    author,
    content: v2String(row.CONTENT),
    ...(poll ? {poll} : {}),
    post_type: v2String(row.POST_TYPE),
    visibility: v2String(row.VISIBILITY),
    language: v2String(row.LANGUAGE),
    location: v2String(row.LOCATION),
    reply_to_post_id: v2NullableNumber(row.REPLY_TO_POST_ID),
    repost_of_post_id: v2NullableNumber(row.REPOST_OF_POST_ID),
    quoted_post_id: v2NullableNumber(row.QUOTED_POST_ID),
    media: await v2GetPostMedia(connection, postId),
    tags: await v2GetPostTags(connection, postId),
    mentions: await v2GetPostMentions(
      connection,
      viewerId,
      postId
    ),
    stats: {
      likes_count: v2Number(row.LIKES_COUNT),
      comments_count: v2Number(row.COMMENTS_COUNT),
      replies_count: v2Number(row.REPLIES_COUNT),
      retweets_count: v2Number(row.RETWEETS_COUNT),
      views_count: v2Number(row.VIEWS_COUNT),
      engagement_score: v2Number(row.ENGAGEMENT_SCORE)
    },
    viewer_state: {
      is_liked: v2Boolean(row.IS_LIKED),
      is_bookmarked: v2Boolean(row.IS_BOOKMARKED),
      can_delete: authorId === viewerId
    },
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || ''
  };
}

// 生成带可见性函数 fn_can_view_post 过滤、点赞/收藏标记及 ROW_NUMBER() 分页的帖子列表 SQL 模板；
// 调用方需将占位符 __ORDER_BY__ 替换为 v2SortOrder() 输出的排序子句。
export function v2PostSelectSql(extraWhere: string): string {
  return `
    SELECT *
    FROM (
      SELECT
        v.post_id,
        v.author_id,
        DBMS_LOB.SUBSTR(v.content, 4000, 1) AS content,
        v.post_type,
        v.reply_to_post_id,
        v.repost_of_post_id,
        v.quoted_post_id,
        v.visibility,
        v.language,
        v.location,
        v.created_at,
        v.updated_at,
        v.likes_count,
        v.comments_count,
        v.replies_count,
        v.retweets_count,
        v.views_count,
        v.engagement_score,
        CASE WHEN EXISTS (
          SELECT 1
          FROM n_post_likes pl
          WHERE pl.post_id = v.post_id
            AND pl.user_id = :viewer_id
        ) THEN 1 ELSE 0 END AS is_liked,
        CASE WHEN EXISTS (
          SELECT 1
          FROM n_post_bookmarks pb
          WHERE pb.post_id = v.post_id
            AND pb.user_id = :viewer_id
        ) THEN 1 ELSE 0 END AS is_bookmarked,
        ROW_NUMBER() OVER (__ORDER_BY__) AS rn
      FROM v_post_feed_item v
      WHERE fn_can_view_post(:viewer_id, v.post_id) = 1
      ${extraWhere}
    )
    WHERE rn BETWEEN :start_row AND :end_row
  `;
}

// 生成与 v2PostSelectSql 保持一致可见性过滤条件的帖子总数统计 SQL。
export function v2PostCountSql(extraWhere: string): string {
  return `
    SELECT COUNT(*) AS total
    FROM v_post_feed_item v
    WHERE fn_can_view_post(:viewer_id, v.post_id) = 1
    ${extraWhere}
  `;
}

// 将客户端 sort 参数白名单映射为安全的 ORDER BY 子句（默认按创建时间倒序）。
export function v2SortOrder(sort: string): string {
  if (sort === 'oldest') return 'ORDER BY v.created_at ASC';
  if (sort === 'popular') {
    return 'ORDER BY v.engagement_score DESC, v.created_at DESC';
  }
  return 'ORDER BY v.created_at DESC';
}

// 将数据库可空数值字段转换为 number | null，空字符串视为 null。
function v2NullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return v2Number(value);
}

// 在观察者可见性约束下按 postId 读取单条帖子并完成完整 DTO 装配。
export async function v2GetPostById(
  connection: oracledb.Connection,
  viewerId: number | null,
  postId: number
): Promise<V2Post | null> {
  const row = await v2One(
    connection,
    v2PostSelectSql('AND v.post_id = :post_id').replace(
      '__ORDER_BY__',
      'ORDER BY v.created_at DESC'
    ),
    {
      viewer_id: viewerId,
      post_id: postId,
      start_row: 1,
      end_row: 1
    }
  );
  return row ? await v2MapPost(connection, viewerId, row) : null;
}

// 读取单条可见帖子，若不存在或无权查看则抛出 404。
export async function v2RequirePostById(
  connection: oracledb.Connection,
  viewerId: number | null,
  postId: number
): Promise<V2Post> {
  const post = await v2GetPostById(connection, viewerId, postId);
  if (!post) v2NotFound('帖子不存在');
  return post;
}

// 将评论视图行映射为 V2Comment DTO，加载评论作者资料并计算当前观察者的删除权限。
export async function v2MapComment(
  connection: oracledb.Connection,
  viewerId: number,
  row: V2DbRecord
): Promise<V2Comment> {
  const authorId = v2Number(row.USER_ID);
  return {
    comment_id: v2Number(row.COMMENT_ID),
    post_id: v2Number(row.POST_ID),
    author: await v2RequirePublicUser(
      connection,
      viewerId,
      authorId
    ),
    parent_comment_id: v2NullableNumber(row.PARENT_COMMENT_ID),
    root_comment_id: v2NullableNumber(row.ROOT_COMMENT_ID),
    content: v2String(row.CONTENT),
    stats: {
      likes_count: v2Number(row.LIKES_COUNT),
      replies_count: v2Number(row.REPLIES_COUNT)
    },
    viewer_state: {
      is_liked: v2Boolean(row.IS_LIKED),
      can_delete: authorId === viewerId
    },
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || ''
  };
}

// 帖子评论可见范围公共 SQL 片段：校验帖子作者与评论作者均活跃、帖子对观察者可见，并剔除双向拉黑用户的评论。
export const v2VisiblePostCommentScope = `FROM v_post_comment_list_item c
  JOIN n_posts p ON p.post_id = c.post_id
  JOIN n_users post_author ON post_author.user_id = p.author_id AND post_author.is_active = 1
  JOIN n_users comment_author ON comment_author.user_id = c.user_id AND comment_author.is_active = 1
  WHERE c.post_id = :post_id
    AND fn_can_view_post(:viewer_id, c.post_id) = 1
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = c.user_id)
         OR (b.target_user_id = :viewer_id AND b.user_id = c.user_id)
    )`;

// 统计指定帖子对当前观察者可见的评论总数。
export async function v2CommentCount(
  connection: oracledb.Connection,
  postId: number,
  viewerId: number
): Promise<number> {
  return await v2Count(
    connection,
    `
    SELECT COUNT(*) AS total
    ${v2VisiblePostCommentScope}
    `,
    { post_id: postId, viewer_id: viewerId }
  );
}

// 将通知记录与可选触发者资料组装为 V2Notification DTO，并解析 JSON 元数据列。
export function v2MapNotification(
  row: V2DbRecord,
  actor: V2PublicUser | null
): V2Notification {
  return {
    notification_id: v2Number(row.NOTIFICATION_ID),
    type: v2String(row.TYPE),
    title: v2String(row.TITLE),
    message: v2String(row.MESSAGE),
    resource_type: v2StringOrNull(row.RESOURCE_TYPE),
    resource_id: v2NullableNumber(row.RESOURCE_ID),
    priority: v2String(row.PRIORITY),
    is_read: v2Number(row.IS_READ),
    read_at: v2DateString(row.READ_AT),
    deleted_at: v2DateString(row.DELETED_AT),
    actor,
    metadata: v2JsonValue(row.METADATA_JSON),
    created_at: v2DateString(row.CREATED_AT) || ''
  };
}

// 补充读取群组扩展分类与有序标签列表（不在基础 v_group_details 视图中的增量元数据）。
async function v2GetGroupMetadata(
  connection: oracledb.Connection,
  groupId: number
): Promise<{
  category: V2Group['category'];
  tags: string[];
}> {
  const group = await v2One(
    connection,
    `
    SELECT category
    FROM n_groups
    WHERE group_id = :group_id
    `,
    { group_id: groupId }
  );
  const tagRows = await v2Rows(
    connection,
    `
    SELECT tag
    FROM n_group_tags
    WHERE group_id = :group_id
    ORDER BY created_at ASC, tag_lower ASC
    `,
    { group_id: groupId }
  );
  return {
    category:
      (v2StringOrNull(group?.CATEGORY) as V2Group['category']) ??
      null,
    tags: tagRows.map(row => v2String(row.TAG))
  };
}

// 将群组视图行装配为 V2Group DTO：加载扩展分类/标签、群主公开资料以及当前观察者的入群成员角色状态。
export async function v2MapGroup(
  connection: oracledb.Connection,
  viewerId: number,
  row: V2DbRecord
): Promise<V2Group> {
  const groupId = v2Number(row.GROUP_ID);
  const ownerId = v2Number(row.OWNER_ID);
  const metadata = await v2GetGroupMetadata(
    connection,
    groupId
  );
  const membership = await v2One(
    connection,
    `
    SELECT role, status, joined_at
    FROM n_group_members
    WHERE group_id = :group_id
      AND user_id = :user_id
    `,
    { group_id: groupId, user_id: viewerId }
  );

  return {
    group_id: groupId,
    name: v2String(row.GROUP_NAME ?? row.NAME),
    slug: v2String(row.SLUG),
    description: v2String(row.DESCRIPTION),
    avatar_url: normalizeNullableStoragePublicUrl(
      v2StringOrNull(row.GROUP_AVATAR_URL ?? row.AVATAR_URL)
    ),
    cover_url: normalizeNullableStoragePublicUrl(
      v2StringOrNull(row.COVER_URL)
    ),
    category: metadata.category,
    tags: metadata.tags,
    owner: await v2RequirePublicUser(
      connection,
      viewerId,
      ownerId
    ),
    privacy: v2String(row.PRIVACY, 'public') as V2GroupPrivacy,
    privacy_desc: v2String(row.PRIVACY_DESC),
    join_approval: v2Boolean(row.JOIN_APPROVAL),
    post_permission: v2String(
      row.POST_PERMISSION,
      'all'
    ) as V2GroupPostPermission,
    member_count: v2Number(row.MEMBER_COUNT),
    post_count: v2Number(row.POST_COUNT),
    is_active: v2Number(row.IS_ACTIVE),
    membership: {
      is_member: Boolean(membership),
      role: membership
        ? (v2String(rowOrNull(membership.ROLE)) as V2GroupRole)
        : null,
      status: membership
        ? v2String(rowOrNull(membership.STATUS))
        : null,
      joined_at: membership
        ? v2DateString(membership.JOINED_AT)
        : null
    },
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || ''
  };
}

// 将 undefined 归一为 null，避免向字段解析工具透传 undefined。
function rowOrNull(value: unknown): unknown {
  return value ?? null;
}

// 查询未软删除的群组详情并映射为 V2Group，不存在时抛出 404。
export async function v2RequireGroup(
  connection: oracledb.Connection,
  viewerId: number,
  groupId: number
): Promise<V2Group> {
  const row = await v2One(
    connection,
    `
    SELECT *
    FROM v_group_details
    WHERE group_id = :group_id
      AND is_deleted = 0
    `,
    { group_id: groupId }
  );
  if (!row) v2NotFound('群组不存在');
  return await v2MapGroup(connection, viewerId, row);
}

// 将逗号分隔的旧式媒体 URL 字符串拆分为标准化后的公开存储 URL 数组。
export function v2MediaUrlArray(value: unknown): string[] {
  const text = v2String(value);
  if (!text) return [];
  return text
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)
    .map(normalizeStoragePublicUrl);
}
// 媒体变体键推导辅助函数，供上方 v2MapMedia 校验 thumb/medium 归属一致性。
import { ownedPreviewKeys } from '~/server/storage/variant-keys';
