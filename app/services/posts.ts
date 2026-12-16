/**
 * 帖子（推文）、多类型时间线、评论与媒体资源映射的前端服务层。
 *
 * 职责与核心流程：
 * - 衔接 `api/v2/posts` 接口层，将帖子、评论、数据分析、作者及附件 DTO 转换为前端 `PostVM`/`CommentVM`；
 * - 针对媒体附件严格区分私有内容与公开内容，按需解析多档位清晰度变体（thumb/medium/original）与 BlurHash 占位图；
 * - 提供统一的时间线路由分发器（`v2ListTimelinePosts`），按场景路由至首页、热门、我的帖子、提及、收藏、点赞或用户主页流。
 */
import type {
  V2ApiMeta,
  V2Comment,
  V2CreateCommentPayload,
  V2CreatePostPayload,
  V2MediaAsset,
  V2PagedResult,
  V2Post,
  V2PostAnalytics,
  V2PublicUser,
  V2RetweetPayload,
  V2TimelineMode,
  V2UpdatePostPayload
} from '@/types/v2';
import type {
  CommentLikeVM,
  CommentPageVM,
  CommentVM,
  CreateCommentFormVM,
  CreatePostFormVM,
  CreateRetweetFormVM,
  PageViewModel,
  PostAnalyticsVM,
  PostAuthorVM,
  PostBookmarkVM,
  PostFeedPageRequest,
  PostLikeVM,
  PostMediaType,
  PostMediaVM,
  PostPageVM,
  PostTimelineType,
  PostVM,
  PreviewPostVM,
  UpdatePostFormVM
} from '@/types/posts';
import {
  v2BookmarkPost as apiBookmarkPost,
  v2CreateComment as apiCreateComment,
  v2CreatePost as apiCreatePost,
  v2CreateRetweet as apiCreateRetweet,
  v2DeleteComment,
  v2DeletePost,
  v2GetPost as apiGetPost,
  v2GetPostAnalytics as apiGetPostAnalytics,
  v2LikeComment as apiLikeComment,
  v2LikePost as apiLikePost,
  v2ListComments as apiListComments,
  v2ListMyBookmarkedPosts as apiListMyBookmarkedPosts,
  v2ListMyLikedPosts as apiListMyLikedPosts,
  v2ListMyPosts as apiListMyPosts,
  v2ListPostReplies as apiListPostReplies,
  v2ListPostRetweets as apiListPostRetweets,
  v2ListPosts as apiListPosts,
  v2ListTagPosts as apiListTagPosts,
  v2ListTrendingPosts as apiListTrendingPosts,
  v2ListUserPosts as apiListUserPosts,
  v2UnlikeComment as apiUnlikeComment,
  v2UnlikePost as apiUnlikePost,
  v2UnbookmarkPost as apiUnbookmarkPost,
  v2UpdatePost as apiUpdatePost,
  v2UploadMedia
} from '@/api/v2/posts';
import {
  normalizePublicMediaUrl,
  normalizeAvatarUrl
} from '@/utils/assets';
import { isPrivateMediaContent } from '@/utils/private-media';
import { isValidMediaBlurHash, parseMediaVariants } from '@/utils/b13-media-multipart';

// 透传无需 ViewModel 转换的删除与媒体上传方法
export {
  v2DeleteComment,
  v2DeletePost,
  v2UploadMedia
} from '@/api/v2/posts';

/** 输出帖子服务层结构化诊断日志，用于排查时间线分支调度与分页映射结果。 */
function logPostsService(
  message: string,
  payload: Record<string, unknown>
): void {
  console.info(`[posts-service] ${message}`, payload);
}

/** 根据后端媒体类型标记或 MIME 前缀区分视频与图片附件。 */
function mediaTypeOf(media: V2MediaAsset): PostMediaType {
  return media.media_type === 'video' ||
    media.mime_type.startsWith('video/')
    ? 'video'
    : 'image';
}

/** 将 v2 分页元信息与已映射条目列表封装为通用 `PageViewModel`。 */
function mapPageMeta<TDto, TViewModel>(
  result: V2PagedResult<TDto>,
  items: TViewModel[]
): PageViewModel<TViewModel> {
  const meta: V2ApiMeta | null = result.meta;
  return {
    items,
    total: meta?.total ?? items.length,
    page: meta?.page ?? 1,
    pageSize: meta?.page_size ?? items.length,
    hasNext: meta?.has_next ?? false
  };
}

/** 将公开用户 DTO 映射为帖子/评论卡片使用的作者视图模型。 */
export function mapPublicUserToPostAuthor(
  user: V2PublicUser
): PostAuthorVM {
  return {
    id: user.user_id,
    username: user.username,
    name: user.display_name,
    avatarUrl: normalizeAvatarUrl(user.avatar_url),
    bio: user.bio,
    location: user.location,
    website: user.website,
    verified: user.is_verified === 1,
    followersCount: user.followers_count,
    followingCount: user.following_count,
    postsCount: user.posts_count,
    likesCount: user.likes_count,
    relation: user.relationship.relation
  };
}

/**
 * 将后端媒体资产 DTO 映射为帖子渲染模型 `PostMediaVM`。
 *
 * 隐私与渲染保护逻辑：
 * - 私有媒体（`isPrivateMediaContent`）保留原始受保护路径、清空公开缩略图并跳过变体与 BlurHash 解析，
 *   改由 `privateFileName` 配合鉴权媒体组件渲染；
 * - 公开媒体则解析并规范化 `thumb/medium/original` 多档位地址与合法的 BlurHash 渐进占位符。
 */
export function mapMediaToPostMedia(
  media: V2MediaAsset
): PostMediaVM {
  const privateContent = isPrivateMediaContent(media.media_id, media.public_url);
  const parsedVariants = !privateContent
    ? parseMediaVariants(media.variants, {
        thumbnailUrl: media.thumbnail_url,
        publicUrl: media.public_url,
        isPrivate: false
      })
    : null;
  const normalizedVariants = parsedVariants
    ? {
        thumb: normalizePublicMediaUrl(parsedVariants.thumb),
        medium: normalizePublicMediaUrl(parsedVariants.medium),
        original: normalizePublicMediaUrl(parsedVariants.original)
      }
    : undefined;
  const validBlurHash = !privateContent && isValidMediaBlurHash(media.blurhash)
    ? media.blurhash
    : undefined;

  return {
    id: media.media_id,
    type: mediaTypeOf(media),
    originalUrl: privateContent ? media.public_url : normalizePublicMediaUrl(media.public_url),
    thumbnailUrl: privateContent ? '' : normalizePublicMediaUrl(
      media.thumbnail_url || media.public_url
    ),
    altText: media.alt_text,
    description: media.description,
    fileName: media.file_name || undefined,
    ...(privateContent ? { privateFileName: media.file_name || '' } : {}),
    ...(validBlurHash ? { blurhash: validBlurHash } : {}),
    ...(normalizedVariants ? { variants: normalizedVariants } : {})
  };
}

/** 将单篇帖子 v2 DTO 映射为完整前端 `PostVM`（包含统计计数、当前查看者互动态、投票及 Markdown 标志）。 */
export function mapPost(dto: V2Post): PostVM {
  return {
    id: dto.post_id,
    ...(dto.poll ? {poll:dto.poll} : {}),
    ...(dto.markdown === undefined ? {} : {markdown:dto.markdown}),
    author: mapPublicUserToPostAuthor(dto.author),
    content: dto.content,
    postType: dto.post_type,
    visibility: dto.visibility,
    language: dto.language,
    location: dto.location,
    replyToPostId: dto.reply_to_post_id,
    repostOfPostId: dto.repost_of_post_id,
    quotedPostId: dto.quoted_post_id,
    media: dto.media.map(mapMediaToPostMedia),
    tags: dto.tags,
    mentions: dto.mentions.map(mapPublicUserToPostAuthor),
    counts: {
      likes: dto.stats.likes_count,
      comments: dto.stats.comments_count,
      replies: dto.stats.replies_count,
      retweets: dto.stats.retweets_count,
      views: dto.stats.views_count,
      engagementScore: dto.stats.engagement_score
    },
    viewer: {
      hasLiked: dto.viewer_state.is_liked,
      hasBookmarked: dto.viewer_state.is_bookmarked,
      canDelete: dto.viewer_state.can_delete
    },
    createdAt: dto.created_at,
    updatedAt: dto.updated_at
  };
}

/** 将单篇帖子的数据分析 DTO 映射为详情分析视图模型。 */
export function mapPostAnalytics(
  dto: V2PostAnalytics
): PostAnalyticsVM {
  return {
    postId: dto.post_id,
    views: dto.views_count,
    likes: dto.likes_count,
    comments: dto.comments_count,
    replies: dto.replies_count,
    retweets: dto.retweets_count,
    engagementScore: dto.engagement_score,
    likeRate: dto.like_rate
  };
}

/** 将帖子 DTO 精简为预览卡片所需的作者与正文摘要视图模型。 */
export function mapPostToPreview(dto: V2Post): PreviewPostVM {
  return {
    id: dto.post_id,
    author: {
      name: dto.author.display_name,
      username: dto.author.username,
      avatarUrl: normalizeAvatarUrl(dto.author.avatar_url)
    },
    content: dto.content
  };
}

/** 将帖子评论 DTO 映射为含楼中楼父/根引用及查看者权限的 `CommentVM`。 */
export function mapComment(dto: V2Comment): CommentVM {
  return {
    id: dto.comment_id,
    postId: dto.post_id,
    author: mapPublicUserToPostAuthor(dto.author),
    parentCommentId: dto.parent_comment_id,
    rootCommentId: dto.root_comment_id,
    content: dto.content,
    counts: {
      likes: dto.stats.likes_count,
      replies: dto.stats.replies_count
    },
    viewer: {
      hasLiked: dto.viewer_state.is_liked,
      canDelete: dto.viewer_state.can_delete
    },
    createdAt: dto.created_at,
    updatedAt: dto.updated_at
  };
}

/** 映射整页帖子列表并打印前 5 条映射前后 ID 对照日志以便链路追踪。 */
function mapPostPage(
  result: V2PagedResult<V2Post>
): PostPageVM {
  const posts = result.items.map(mapPost);
  logPostsService('mapPostPage', {
    rawCount: result.items.length,
    mappedCount: posts.length,
    meta: result.meta,
    rawFirstIds: result.items
      .slice(0, 5)
      .map(post => post.post_id),
    mappedFirstIds: posts.slice(0, 5).map(post => post.id)
  });
  return mapPageMeta(result, posts);
}

/** 映射整页评论列表及其分页元信息。 */
function mapCommentPage(
  result: V2PagedResult<V2Comment>
): CommentPageVM {
  const comments = result.items.map(mapComment);
  return mapPageMeta(result, comments);
}

/** 将发帖表单映射为 v2 创建帖子请求体（仅在有值时附带 `poll` 与 `markdown` 字段）。 */
function mapCreatePostForm(
  form: CreatePostFormVM
): V2CreatePostPayload {
  return {
    ...(form.poll ? {poll:form.poll} : {}),
    ...(form.markdown === undefined ? {} : {markdown:form.markdown}),
    content: form.content,
    visibility: form.visibility,
    media_ids: form.mediaIds,
    tag_names: form.tagNames,
    mention_user_ids: form.mentionUserIds,
    reply_to_post_id: form.replyToPostId,
    repost_of_post_id: form.repostOfPostId,
    quoted_post_id: form.quotedPostId,
    location: form.location
  };
}

/** 将帖子编辑表单映射为 v2 更新载荷。 */
function mapUpdatePostForm(
  form: UpdatePostFormVM
): V2UpdatePostPayload {
  return {
    ...(form.markdown === undefined ? {} : {markdown:form.markdown}),
    content: form.content,
    visibility: form.visibility,
    language: form.language,
    location: form.location,
    media_ids: form.mediaIds,
    tag_names: form.tagNames,
    mention_user_ids: form.mentionUserIds
  };
}

/** 将评论发表表单映射为 v2 创建评论载荷。 */
function mapCreateCommentForm(
  form: CreateCommentFormVM
): V2CreateCommentPayload {
  return {
    content: form.content,
    parent_comment_id: form.parentCommentId
  };
}

/** 将转发/引用表单映射为 v2 转发请求载荷。 */
function mapCreateRetweetForm(
  form: CreateRetweetFormVM
): V2RetweetPayload {
  return {
    content: form.content,
    visibility: form.visibility
  };
}

/** 校验并规范化外部或路由传入的时间线类型字符串，非法值安全回退为 `'home'`。 */
export function normalizePostTimelineType(
  value: string
): PostTimelineType {
  if (
    value === 'home' ||
    value === 'my_tweets' ||
    value === 'mention' ||
    value === 'bookmark' ||
    value === 'likes' ||
    value === 'trending' ||
    value === 'user'
  ) {
    return value;
  }

  return 'home';
}

/** 按分页、排序、时间线模式及搜索词查询帖子列表。 */
export async function v2ListPosts(query: {
  page?: number;
  pageSize?: number;
  sort?: 'newest' | 'oldest' | 'popular';
  timeline?: V2TimelineMode;
  q?: string;
} = {}): Promise<PostPageVM> {
  return mapPostPage(await apiListPosts({
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort,
    timeline: query.timeline,
    q: query.q
  }));
}

/** 按话题标签名称分页查询关联帖子列表。 */
export async function v2ListTagPosts(name: string, page: number, pageSize: number): Promise<PostPageVM> {
  return mapPostPage(await apiListTagPosts(name, { page, page_size: pageSize }));
}

/** 查询轻量帖子预览分页列表（用于侧栏/弹窗等无需完整媒体与统计的预览场景）。 */
export async function v2ListPostPreviews(query: {
  page?: number;
  pageSize?: number;
  sort?: 'newest' | 'oldest' | 'popular';
  timeline?: 'home' | 'mentions';
  q?: string;
} = {}): Promise<PageViewModel<PreviewPostVM>> {
  const result = await apiListPosts({
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort,
    timeline: query.timeline,
    q: query.q
  });
  return mapPageMeta(result, result.items.map(mapPostToPreview));
}

/** 分页获取全站热门趋势帖子流。 */
export async function v2ListTrendingPosts(query: {
  page?: number;
  pageSize?: number;
} = {}): Promise<PostPageVM> {
  return mapPostPage(await apiListTrendingPosts({
    page: query.page,
    page_size: query.pageSize
  }));
}

/** 分页获取指定用户发布的公开/可见帖子列表。 */
export async function v2ListUserPosts(
  userId: number,
  query: {
    page?: number;
    pageSize?: number;
    sort?: 'newest' | 'oldest' | 'popular';
  } = {}
): Promise<PostPageVM> {
  return mapPostPage(await apiListUserPosts(userId, {
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort
  }));
}

/** 分页获取当前登录用户自己发布的帖子列表（支持关键词搜索）。 */
export async function v2ListMyPosts(query: {
  page?: number;
  pageSize?: number;
  sort?: 'newest' | 'oldest' | 'popular';
  q?: string;
} = {}): Promise<PostPageVM> {
  return mapPostPage(await apiListMyPosts({
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort,
    q: query.q
  }));
}

/** 分页获取当前用户收藏夹中的帖子列表。 */
export async function v2ListMyBookmarkedPosts(query: {
  page?: number;
  pageSize?: number;
  sort?: 'newest' | 'oldest' | 'popular';
} = {}): Promise<PostPageVM> {
  return mapPostPage(await apiListMyBookmarkedPosts({
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort
  }));
}

/** 分页获取当前用户点赞过的帖子列表。 */
export async function v2ListMyLikedPosts(query: {
  page?: number;
  pageSize?: number;
  sort?: 'newest' | 'oldest' | 'popular';
} = {}): Promise<PostPageVM> {
  return mapPostPage(await apiListMyLikedPosts({
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort
  }));
}

/** 分页获取指定帖子的回复贴列表。 */
export async function v2ListPostReplies(
  postId: number,
  query: {
    page?: number;
    pageSize?: number;
    sort?: 'newest' | 'oldest' | 'popular';
  } = {}
): Promise<PostPageVM> {
  return mapPostPage(await apiListPostReplies(postId, {
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort
  }));
}

/** 分页获取指定帖子的转发贴列表。 */
export async function v2ListPostRetweets(
  postId: number,
  query: {
    page?: number;
    pageSize?: number;
    sort?: 'newest' | 'oldest' | 'popular';
  } = {}
): Promise<PostPageVM> {
  return mapPostPage(await apiListPostRetweets(postId, {
    page: query.page,
    page_size: query.pageSize,
    sort: query.sort
  }));
}

/**
 * 统一时间线分页入口：根据 `request.type` 路由到对应后端列表接口，
 * 并在所有分支记录结构化调度日志；`user` 分支缺省 `userId` 时回落到首页流。
 */
export async function v2ListTimelinePosts(
  request: PostFeedPageRequest
): Promise<PostPageVM> {
  const query = {
    page: request.page,
    pageSize: request.pageSize
  };

  if (request.type === 'trending') {
    logPostsService('timeline:branch', {
      type: request.type,
      userId: request.userId,
      page: request.page,
      pageSize: request.pageSize,
      branch: 'trending'
    });
    return await v2ListTrendingPosts(query);
  }

  if (request.type === 'my_tweets') {
    logPostsService('timeline:branch', {
      type: request.type,
      userId: request.userId,
      page: request.page,
      pageSize: request.pageSize,
      branch: 'my-posts'
    });
    return await v2ListMyPosts(query);
  }

  if (request.type === 'mention') {
    logPostsService('timeline:branch', {
      type: request.type,
      userId: request.userId,
      page: request.page,
      pageSize: request.pageSize,
      branch: 'mentions'
    });
    return await v2ListPosts({
      ...query,
      sort: request.sort ?? 'newest',
      timeline: 'mentions'
    });
  }

  if (request.type === 'bookmark') {
    logPostsService('timeline:branch', {
      type: request.type,
      userId: request.userId,
      page: request.page,
      pageSize: request.pageSize,
      branch: 'bookmarks'
    });
    return await v2ListMyBookmarkedPosts({
      ...query,
      sort: request.sort ?? 'newest'
    });
  }

  if (request.type === 'likes') {
    logPostsService('timeline:branch', {
      type: request.type,
      userId: request.userId,
      page: request.page,
      pageSize: request.pageSize,
      branch: 'my-likes'
    });
    return await v2ListMyLikedPosts({
      ...query,
      sort: request.sort ?? 'newest'
    });
  }

  if (request.type === 'user' && request.userId) {
    logPostsService('timeline:branch', {
      type: request.type,
      userId: request.userId,
      page: request.page,
      pageSize: request.pageSize,
      branch: 'user-posts'
    });
    return await v2ListUserPosts(request.userId, {
      ...query,
      sort: request.sort ?? 'newest'
    });
  }

  logPostsService('timeline:branch', {
    type: request.type,
    userId: request.userId,
    page: request.page,
    pageSize: request.pageSize,
    branch: 'home'
  });
  return await v2ListPosts({
    ...query,
    sort: request.sort ?? 'newest',
    timeline: 'home'
  });
}

/** 获取单篇帖子详情（支持通过 `AbortSignal` 取消过期的详情请求）。 */
export async function v2GetPost(
  postId: number,
  signal?: AbortSignal
): Promise<PostVM> {
  return mapPost(await apiGetPost(postId, signal));
}

/** 获取指定帖子的曝光、点赞率与互动得分统计。 */
export async function v2GetPostAnalytics(
  postId: number
): Promise<PostAnalyticsVM> {
  return mapPostAnalytics(await apiGetPostAnalytics(postId));
}

/** 发布新帖子并返回服务端落库后的完整视图模型。 */
export async function v2CreatePost(
  form: CreatePostFormVM
): Promise<PostVM> {
  return mapPost(await apiCreatePost(mapCreatePostForm(form)));
}

/** 编辑更新已有帖子内容或可见性，并返回更新后的视图模型。 */
export async function v2UpdatePost(
  postId: number,
  form: UpdatePostFormVM,
  signal?: AbortSignal
): Promise<PostVM> {
  return mapPost(
    await apiUpdatePost(postId, mapUpdatePostForm(form), signal)
  );
}

// 透传幂等写操作“未确认落库”错误类型，供 UI 引导用户刷新核对而不盲目重复提交
export { UnconfirmedPostError, UnconfirmedPostUpdateError, UnconfirmedRetweetError } from '@/api/v2/posts';

/** 转发或带评引用指定帖子，返回新生成的转发贴视图模型。 */
export async function v2CreateRetweet(
  postId: number,
  form: CreateRetweetFormVM
): Promise<PostVM> {
  return mapPost(await apiCreateRetweet(postId, mapCreateRetweetForm(form)));
}

/** 为指定帖子点赞并返回最新点赞态与计数。 */
export async function v2LikePost(
  postId: number
): Promise<PostLikeVM> {
  const result = await apiLikePost(postId);
  return {
    postId: result.post_id,
    isLiked: result.is_liked,
    likesCount: result.likes_count
  };
}

/** 取消对指定帖子的点赞并返回最新点赞态与计数。 */
export async function v2UnlikePost(
  postId: number
): Promise<PostLikeVM> {
  const result = await apiUnlikePost(postId);
  return {
    postId: result.post_id,
    isLiked: result.is_liked,
    likesCount: result.likes_count
  };
}

/** 收藏指定帖子。 */
export async function v2BookmarkPost(
  postId: number
): Promise<PostBookmarkVM> {
  const result = await apiBookmarkPost(postId);
  return {
    postId: result.post_id,
    isBookmarked: result.is_bookmarked
  };
}

/** 取消收藏指定帖子。 */
export async function v2UnbookmarkPost(
  postId: number
): Promise<PostBookmarkVM> {
  const result = await apiUnbookmarkPost(postId);
  return {
    postId: result.post_id,
    isBookmarked: result.is_bookmarked
  };
}

/** 分页查询帖子评论列表，支持排序及通过 `commentId` 定位目标评论上下文。 */
export async function v2ListComments(
  postId: number,
  query: {
    page?: number;
    pageSize?: number;
    commentId?: number;
    sort?: 'newest' | 'oldest' | 'popular';
  } = {}
): Promise<CommentPageVM> {
  return mapCommentPage(await apiListComments(postId, {
    page: query.page,
    page_size: query.pageSize,
    ...(query.commentId === undefined ? {} : {comment_id: query.commentId}),
    sort: query.sort
  }));
}

/** 发表帖子评论或回复评论并返回新评论视图模型。 */
export async function v2CreateComment(
  postId: number,
  form: CreateCommentFormVM
): Promise<CommentVM> {
  return mapComment(await apiCreateComment(postId, mapCreateCommentForm(form)));
}

/** 为指定评论点赞并返回最新点赞态与计数。 */
export async function v2LikeComment(
  commentId: number
): Promise<CommentLikeVM> {
  const result = await apiLikeComment(commentId);
  return {
    commentId: result.comment_id,
    isLiked: result.is_liked,
    likesCount: result.likes_count
  };
}

/** 取消对指定评论的点赞并返回最新点赞态与计数。 */
export async function v2UnlikeComment(
  commentId: number
): Promise<CommentLikeVM> {
  const result = await apiUnlikeComment(commentId);
  return {
    commentId: result.comment_id,
    isLiked: result.is_liked,
    likesCount: result.likes_count
  };
}
