/**
 * 帖子、评论与信息流领域前端视图模型（ViewModel）及通用分页契约定义。
 * 承接 `v2.ts` 中的帖子/评论/媒体协议结构，为时间线、帖子详情、发布编辑器、评论树及统计看板提供统一的驼峰类型。
 * 其中的 `PageViewModel<T>` 同时被 account、moderation、notifications、users 等多个类型模块复用。
 */
import type {
  V2CreatePostPoll,
  V2PostPoll,
  V2PostSort,
  V2PostVisibility
} from '@/types/v2';

/** 前端支持的信息流时间线类型：首页、我的帖子、提及、收藏、点赞、热门及指定用户主页。 */
export type PostTimelineType =
  | 'home'
  | 'my_tweets'
  | 'mention'
  | 'bookmark'
  | 'likes'
  | 'trending'
  | 'user';

/** 信息流分页请求参数；仅当 `type === 'user'` 时需要传入目标 `userId`。 */
export interface PostFeedPageRequest {
  type: PostTimelineType;
  page?: number;
  pageSize?: number;
  userId?: number;
  sort?: V2PostSort;
}

/** 前端通用分页列表视图模型，被各业务域的分页别名类型复用。 */
export interface PageViewModel<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasNext: boolean;
}

/** 帖子与评论卡片内嵌的作者信息快照，附带统计计数及与当前用户的社交关系标识。 */
export interface PostAuthorVM {
  id: number;
  username: string;
  name: string;
  avatarUrl: string;
  bio: string;
  location: string;
  website: string;
  verified: boolean;
  followersCount: number;
  followingCount: number;
  postsCount: number;
  likesCount: number;
  relation: string;
}

/** 帖子支持的媒体大类。 */
export type PostMediaType = 'image' | 'video';

/** B1.3 多规格图片变体 URL 集合（缩略图、中等尺寸、原图）。 */
export interface PostMediaVariantsVM {
  thumb: string;
  medium: string;
  original: string;
}

/** 帖子附带的单个媒体视图模型，兼容传统 URL 字段以及 B1.3 的 BlurHash 占位图与多规格变体。 */
export interface PostMediaVM {
  id: number;
  type: PostMediaType;
  originalUrl: string;
  thumbnailUrl: string;
  altText: string | null;
  description: string | null;
  fileName?: string;
  /** 私有媒体文件名；存在时表明该资产受鉴权保护，需走私有内容路由。 */
  privateFileName?: string;
  /** 可选 28 字符 BlurHash，用于图片加载前的渐进式模糊占位渲染。 */
  blurhash?: string | null;
  variants?: PostMediaVariantsVM | null;
}

/** 帖子互动与曝光汇总计数，用于详情展示及热度排序。 */
export interface PostCountsVM {
  likes: number;
  comments: number;
  replies: number;
  retweets: number;
  views: number;
  engagementScore: number;
}

/** 当前查看者针对单条帖子的个性化交互状态与删除权限。 */
export interface PostViewerStateVM {
  hasLiked: boolean;
  hasBookmarked: boolean;
  canDelete: boolean;
}

/** 帖子完整视图模型，覆盖纯文本/Markdown、投票、回复/转发/引用链路、媒体附件及查看者状态。 */
export interface PostVM {
  markdown?: string;
  poll?: V2PostPoll;
  id: number;
  author: PostAuthorVM;
  content: string;
  postType: string;
  visibility: string;
  language: string;
  location: string;
  replyToPostId: number | null;
  repostOfPostId: number | null;
  quotedPostId: number | null;
  media: PostMediaVM[];
  tags: string[];
  mentions: PostAuthorVM[];
  counts: PostCountsVM;
  viewer: PostViewerStateVM;
  createdAt: string;
  updatedAt: string;
}

/** 单条评论的点赞与回复统计计数。 */
export interface CommentCountsVM {
  likes: number;
  replies: number;
}

/** 当前查看者针对单条评论的点赞状态与删除权限。 */
export interface CommentViewerStateVM {
  hasLiked: boolean;
  canDelete: boolean;
}

/** 扁平结构的评论视图模型，通过 `parentCommentId` 与 `rootCommentId` 标识楼中楼层级。 */
export interface CommentVM {
  id: number;
  postId: number;
  author: PostAuthorVM;
  parentCommentId: number | null;
  rootCommentId: number | null;
  content: string;
  counts: CommentCountsVM;
  viewer: CommentViewerStateVM;
  createdAt: string;
  updatedAt: string;
}

/** 前端按父子关系组装后的嵌套评论树节点。 */
export interface NestedCommentVM extends CommentVM {
  children: NestedCommentVM[];
}

/** 引用帖/回复预览场景下使用的轻量帖子摘要。 */
export interface PreviewPostVM {
  id: number;
  author: {
    name: string;
    username: string;
    avatarUrl: string;
  };
  content: string;
}

/** 发帖/回复/引用/转发表单载荷；正文可由纯文本 `content` 或 `markdown` 提供，并支持附带投票与媒体 ID。 */
export interface CreatePostFormVM {
  markdown?: string;
  poll?: V2CreatePostPoll;
  content?: string;
  visibility?: V2PostVisibility;
  mediaIds?: number[];
  tagNames?: string[];
  mentionUserIds?: number[];
  replyToPostId?: number | null;
  repostOfPostId?: number | null;
  quotedPostId?: number | null;
  location?: string;
}

/** 编辑已有帖子的局部更新表单；传 `null` 可显式清空 Markdown 或位置字段。 */
export interface UpdatePostFormVM {
  markdown?: string | null;
  content?: string;
  visibility?: V2PostVisibility;
  language?: string;
  location?: string | null;
  mediaIds?: number[];
  tagNames?: string[];
  mentionUserIds?: number[];
}

/** 转发（带可选评论与可见性覆盖）提交表单。 */
export interface CreateRetweetFormVM {
  content?: string;
  visibility?: V2PostVisibility;
}

/** 发表评论表单；传入 `parentCommentId` 表示回复指定评论。 */
export interface CreateCommentFormVM {
  content: string;
  parentCommentId?: number | null;
}

/** 帖子列表分页结果别名。 */
export type PostPageVM = PageViewModel<PostVM>;
/** 评论列表分页结果别名。 */
export type CommentPageVM = PageViewModel<CommentVM>;

/** 帖子点赞/取消点赞操作返回的最新点赞状态与总数。 */
export interface PostLikeVM {
  postId: number;
  isLiked: boolean;
  likesCount: number;
}

/** 帖子收藏/取消收藏操作返回的最新书签状态。 */
export interface PostBookmarkVM {
  postId: number;
  isBookmarked: boolean;
}

/** 单条帖子的互动分析指标快照（含点赞率与综合互动分）。 */
export interface PostAnalyticsVM {
  postId: number;
  views: number;
  likes: number;
  comments: number;
  replies: number;
  retweets: number;
  engagementScore: number;
  likeRate: number;
}

/** 评论点赞/取消点赞操作返回的最新点赞状态与总数。 */
export interface CommentLikeVM {
  commentId: number;
  isLiked: boolean;
  likesCount: number;
}
