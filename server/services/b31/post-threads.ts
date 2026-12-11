import { b31NotFound, b31Unprocessable } from './errors';

export const MAX_THREAD_POSTS = 25;
export const MAX_POST_CONTENT_CHARS = 2000;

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

export interface ThreadVisibilityContext {
  viewerId: number;
  isBlockedPair?: (a: number, b: number) => boolean;
  isFollowing?: (viewer: number, author: number) => boolean;
}

function canViewThreadPost(post: ThreadPostRecord, ctx: ThreadVisibilityContext): boolean {
  if (post.deleted) return false;
  if (post.authorId === ctx.viewerId) return true;
  if (ctx.isBlockedPair?.(ctx.viewerId, post.authorId)) return false;
  if (post.visibility === 'public') return true;
  if (post.visibility === 'followers') return Boolean(ctx.isFollowing?.(ctx.viewerId, post.authorId));
  return false;
}

export function createPostThreadStore() {
  let nextPostId = 1;
  let nextThreadId = 1;
  const posts = new Map<number, ThreadPostRecord>();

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
      const content =
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).content === 'string'
            ? ((entry as Record<string, unknown>).content as string)
            : '';
      const trimmed = content.trim();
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

  function getAllByAuthor(authorId: number): ThreadPostRecord[] {
    return Array.from(posts.values()).filter(p => p.authorId === authorId && !p.deleted);
  }

  return { createThread, getThread, getAllByAuthor };
}

export const defaultPostThreadStore = createPostThreadStore();
