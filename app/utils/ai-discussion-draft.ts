/**
 * 帖子讨论上下文转 AI 草稿与跨路由暂存工具。
 * 负责将公开帖子及其关联评论按安全边界（公开可见、最多 20 条评论、总 UTF-8 字节 <= 16 KiB）拼装为 AI 讨论草稿，
 * 并通过基于 `WeakMap` 的应用级一次性暂存槽在页面跳转期间安全传递草稿内容。
 */

/** 参与拼装 AI 讨论草稿的最小帖子结构。 */
interface DiscussionPost {
  id: number;
  visibility: string;
  content: string;
}

/** 参与拼装 AI 讨论草稿的最小评论结构。 */
interface DiscussionComment {
  postId: number;
  content: string;
}

/**
 * 将公开帖子正文与其归属评论拼接为以空行分隔的 AI 讨论草稿文本。
 * 约束与边界：
 * - 仅允许 `visibility === 'public'` 且非空的帖子，避免私密内容被带入 AI 上下文；
 * - 整段草稿 UTF-8 字节上限为 16384（16 KiB），正文自身超限时直接返回空串；
 * - 最多附加 20 条归属同一 `post.id` 的非空评论，遇字节上限即停止追加。
 */
export function discussionDraft(post: DiscussionPost, comments: readonly DiscussionComment[]): string {
  const content = post.content.trim();
  if (post.visibility !== 'public' || !content) return '';
  const encoder = new TextEncoder();
  let bytes = encoder.encode(content).length;
  if (bytes > 16384) return '';
  const parts = [content];
  for (const comment of comments) {
    // parts[0] 为帖子正文，因此 parts.length > 20 对应已附加满 20 条评论。
    if (parts.length > 20) break;
    const text = comment.content.trim();
    if (comment.postId !== post.id || !text) continue;
    // 预留段落分隔符 "\n\n" 所占的 2 字节，确保最终拼接结果严格不超过 16 KiB。
    const size = 2 + encoder.encode(text).length;
    if (bytes + size > 16384) break;
    parts.push(text);
    bytes += size;
  }
  return parts.join('\n\n');
}

/** 以 Nuxt 应用实例为键的弱引用暂存表，避免 SSR 多请求串扰及客户端内存泄漏。 */
const pending = new WeakMap<object, { revision: number; text: string }>();

/**
 * 在指定应用实例上暂存一条带修订号（`revision`）的讨论草稿，并返回一个仅清理本次写入的撤销函数。
 * 撤销函数通过对象引用比对，避免误删后续新写入的草稿。
 */
export function stageDiscussionDraft(app: object, revision: number, text: string): () => void {
  const draft = { revision, text };
  pending.set(app, draft);
  return () => {
    if (pending.get(app) === draft) pending.delete(app);
  };
}

/**
 * 一次性取出并清空当前应用实例的暂存草稿；仅当 `revision` 完全匹配时返回草稿文本，否则返回空串。
 * 无论修订号是否匹配都会消费并删除槽位，防止陈旧草稿残留。
 */
export function takeDiscussionDraft(app: object, revision: number): string {
  const draft = pending.get(app);
  pending.delete(app);
  return draft?.revision === revision ? draft.text : '';
}
