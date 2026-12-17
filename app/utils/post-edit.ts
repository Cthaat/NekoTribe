/**
 * 帖子编辑流程辅助工具。
 * 职责：负责编辑目标帖子 ID 校验、表单差异（Patch）计算（含 Markdown 摘要同步与话题标签合并去重）、
 * 媒体附件保留列表推导，以及编辑归属权前置校验。
 */
import type { PostVM, UpdatePostFormVM } from '@/types/posts';
import type { V2PostVisibility } from '@/types/v2';
import { markdownExcerpt } from './post-markdown';

/** 帖子编辑页面的表单状态结构。 */
export interface PostEditForm {
  content: string;
  markdown?: boolean;
  visibility: V2PostVisibility;
  language: string;
  location: string;
  tags: string;
}

/** 将路由参数中的正整数字符串解析为安全整数帖子 ID，非法格式或溢出时返回 `null`。 */
export function postEditTarget(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * 对比帖子初始表单 `initial` 与用户当前草稿 `draft`，构造最小化更新补丁 `UpdatePostFormVM`。
 * 核心逻辑：
 * 1. 正文或 Markdown 模式变更时：开启 Markdown 则用码点安全摘要填充 `content` 并将原文写入 `markdown`；
 *    从 Markdown 切回纯文本时显式下发 `markdown: null` 通知后端清除 Markdown 字段。
 * 2. 正文或标签输入框变更时：合并正文中的 `#话题` 与手动输入标签，归一化为小写、截断 32 字符、去重并限制最多 8 个；
 *    仅在手动标签变化或最终归一化标签集合变化时写入 `tagNames`。
 */
export function postEditPatch(initial: PostEditForm, draft: PostEditForm): UpdatePostFormVM {
  const patch: UpdatePostFormVM = {};
  // 处理正文内容与 Markdown 渲染模式的联动更新
  if (draft.content !== initial.content || !!draft.markdown !== !!initial.markdown) {
    patch.content = draft.markdown ? markdownExcerpt(draft.content) : draft.content;
    if (draft.markdown) patch.markdown = draft.content;
    else if (initial.markdown) patch.markdown = null;
  }
  if (draft.visibility !== initial.visibility) patch.visibility = draft.visibility;
  if (draft.language !== initial.language) patch.language = draft.language;
  if (draft.location !== initial.location) patch.location = draft.location;
  // 提取并归一化正文内联 #hashtag 与独立标签输入框的并集，仅在确有变更时下发 tagNames
  if (draft.tags !== initial.tags || draft.content !== initial.content) {
    const tags = (form: PostEditForm) => [...new Set([
      ...Array.from(form.content.matchAll(/#([\p{L}\p{N}_]+)/gu), match => match[1] ?? ''),
      ...form.tags.split(/[\s,，]+/u)
    ].map(tag => tag.trim().replace(/^#+/, '').toLowerCase().slice(0, 32)).filter(Boolean))].slice(0, 8);
    const next = tags(draft);
    if (draft.tags !== initial.tags || JSON.stringify(next) !== JSON.stringify(tags(initial))) patch.tagNames = next;
  }
  return patch;
}

/**
 * 根据待删除 ID 集合与“移除全部私密媒体”开关计算需保留的媒体 ID 列表。
 * 若全部原有媒体均被保留，则返回 `undefined` 以省略补丁字段，避免不必要的后端媒体重写。
 */
export function postEditMediaIds(
  media: PostVM['media'],
  removed: ReadonlySet<number>,
  removePrivate: boolean
): number[] | undefined {
  const retained = media.filter(item =>
    !removed.has(item.id) && (!removePrivate || item.privateFileName === undefined));
  return retained.length === media.length ? undefined : retained.map(item => item.id);
}

/** 校验待编辑帖子对象与目标 ID 匹配，且其作者确为当前登录用户 `ownerId`。 */
export function postEditOwned(post: PostVM, postId: number, ownerId: number): boolean {
  return ownerId > 0 && post.id === postId && post.author.id === ownerId;
}
