/**
 * AI 生成帖子草稿的跨路由一次性暂存工具。
 * 借助按应用实例隔离的 `WeakMap` 与修订号（`revision`）匹配机制，将 AI 助手生成的待发帖正文
 * 安全移交至发帖编辑器，避免全局单例在 SSR 请求间串扰或残留旧草稿。
 */

/** 暂存的 AI 帖子草稿条目，绑定写入时的修订号以校验消费时效。 */
interface AiPostDraft {
  text: string;
  revision: number;
}

/** 按应用实例弱引用存储待消费草稿，实例销毁后自动释放内存。 */
const pending = new WeakMap<object, AiPostDraft>();

/**
 * 在应用实例上暂存一条 AI 帖子草稿，返回仅清理当前写入引用的取消函数。
 * 若在取消前已有更新的草稿覆盖槽位，取消函数不会误删新草稿。
 */
export function stageAiPostDraft(app: object, revision: number, text: string): () => void {
  const draft = { revision, text };
  pending.set(app, draft);
  return () => {
    if (pending.get(app) === draft) pending.delete(app);
  };
}

/**
 * 一次性取出并清空应用实例上的 AI 帖子草稿。
 * 仅当暂存草稿的 `revision` 与调用方期望一致时返回正文，否则返回空字符串。
 */
export function takeAiPostDraft(app: object, revision: number): string {
  const draft = pending.get(app);
  pending.delete(app);
  return draft?.revision === revision ? draft.text : '';
}
