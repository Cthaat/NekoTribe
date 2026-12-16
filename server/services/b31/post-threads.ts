/**
 * B3.1 帖子串联（Post Thread）内存存储与可见性控制服务：
 * 支持单次创建 1~25 条有序串联帖，并按查看者身份、双向拉黑与关注关系过滤串联阅读视图。
 */
import { b31NotFound, b31Unprocessable } from './errors';

/** 单条串联最多包含的帖子数量上限。 */
export const MAX_THREAD_POSTS = 25;
/** 串联中单条帖子的最大 Unicode 字符数上限。 */
export const MAX_POST_CONTENT_CHARS = 2000;

/** 串联中的单条帖子持久化记录。 */
export interface ThreadPostRecord {
  id: number;
  authorId: number;
  threadId: number;
  threadPosition: number;
  content: string;
  visibility: 'public' | 'followers' | 'private';
  deleted: boolean;
  createdAt: string;
}

/** 读取串联时的查看者身份与社交关系判定回调上下文。 */
export interface ThreadVisibilityContext {
  viewerId: number;
  isBlockedPair?: (a: number, b: number) => boolean;
  isFollowing?: (viewer: number, author: number) => boolean;
}

/**
 * 判定单条串联帖对当前查看者是否可见：
 * 已删帖一律不可见；作者本人可见；存在双向拉黑关系不可见；`followers` 需满足关注关系；`private` 仅作者可见。
 */
function canViewThreadPost(post: ThreadPostRecord, ctx: ThreadVisibilityContext): boolean {
  if (post.deleted) return false;
  if (post.authorId === ctx.viewerId) return true;
  if (ctx.isBlockedPair?.(ctx.viewerId, post.authorId)) return false;
  if (post.visibility === 'public') return true;
  if (post.visibility === 'followers') return Boolean(ctx.isFollowing?.(ctx.viewerId, post.authorId));
  return false;
}

/** 创建帖子串联内存存储实例，提供原子建链、按任意节点读取整链及按作者检索能力。 */
export function createPostThreadStore() {
  let nextPostId = 1;
  let nextThreadId = 1;
  const posts = new Map<number, ThreadPostRecord>();

  /**
   * 原子创建一条帖子串联：先全量校验所有条目非空且不超过 2000 个 Unicode 字符，
   * 全部通过后再统一分配 `threadId` 与 1-based `threadPosition` 写入存储，避免部分写入。
   */
  function createThread(
    authorId: number,
    items: unknown,
    visibility: ThreadPostRecord['visibility'] = 'public',
    now = new Date()
  ): { threadId: number; posts: ThreadPostRecord[] } {
    if (!Array.isArray(items) || items.length < 1 || items.length > MAX_THREAD_POSTS) {
      b31Unprocessable(`帖子串联长度必须在 1 到 ${MAX_THREAD_POSTS} 条之间`);
    }
    const normalized: string[] = items.map((entry, idx) => {
      // 兼容纯字符串数组或 `{ content: string }` 对象数组两种输入形态。
      const content =
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).content === 'string'
            ? ((entry as Record<string, unknown>).content as string)
            : '';
      const trimmed = content.trim();
      // 使用 `Array.from` 按 Unicode 码点计数，避免 Emoji 代理对被误算为 2 字符。
      if (!trimmed || Array.from(content).length > MAX_POST_CONTENT_CHARS) {
        b31Unprocessable(`串联第 ${idx + 1} 条内容为空或超出限制`);
      }
      return content;
    });

    const threadId = nextThreadId++;
    const stamp = now.toISOString();
    const created: ThreadPostRecord[] = normalized.map((content, idx) => {
      const record: ThreadPostRecord = {
        id: nextPostId++,
        authorId,
        threadId,
        threadPosition: idx + 1,
        content,
        visibility,
        deleted: false,
        createdAt: stamp
      };
      posts.set(record.id, record);
      return record;
    });
    return { threadId, posts: created };
  }

  /**
   * 根据串联内任意一条 `postId` 读取完整可见串联：
   * 若锚点帖不存在或对查看者不可见则统一返回 404，随后过滤同链可见帖子并按 `threadPosition` 升序排列。
   */
  function getThread(postId: number, ctx: ThreadVisibilityContext): { threadId: number; posts: ThreadPostRecord[] } {
    const anchor = posts.get(postId);
    if (!anchor || !canViewThreadPost(anchor, ctx)) {
      b31NotFound('帖子串联不存在或不可见');
    }
    const items = Array.from(posts.values())
      .filter(p => p.threadId === anchor.threadId && canViewThreadPost(p, ctx))
      .sort((a, b) => a.threadPosition - b.threadPosition);
    return { threadId: anchor.threadId, posts: items };
  }

  /** 查询指定作者名下所有未删除的串联帖子记录。 */
  function getAllByAuthor(authorId: number): ThreadPostRecord[] {
    return Array.from(posts.values()).filter(p => p.authorId === authorId && !p.deleted);
  }

  return { createThread, getThread, getAllByAuthor };
}

/** 默认进程级单例帖子串联存储，供 B3.1 串联路由与列表时间线共用。 */
export const defaultPostThreadStore = createPostThreadStore();
