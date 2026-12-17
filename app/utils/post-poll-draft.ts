/**
 * 帖子投票（Poll）草稿构造、时区双向转换与提交前校验工具。
 * 职责：读取跨端规范 `specifications/requirements/post-polls.json`，
 * 在前端 `datetime-local` 表单模型与接口 ISO-8601 UTC 负载之间进行转换并执行完整性校验。
 */
import type { V2CreatePostPoll } from '@/types/v2';
import policy from '../../specifications/requirements/post-polls.json';

/** 前端投票编辑器绑定的草稿模型；`closesLocal` 为 `YYYY-MM-DDTHH:mm` 格式的本地时间字符串。 */
export interface PostPollDraft {
  options: string[];
  multiple: boolean;
  closesLocal: string;
}

/** 跨端规范约束的投票选项最少与最多数量限制。 */
export const postPollLimits = {min:policy.min_options,max:policy.max_options};

/** 生成一份新建投票的初始草稿：默认 2 个空选项、单选模式、截止时间为 `now` 起 24 小时后。 */
export function newPostPollDraft(now = Date.now()): PostPollDraft {
  return openPostPollDraft({options:['',''],multiple:false,closes_at:new Date(now + 86_400_000).toISOString()});
}

/**
 * 将接口投票数据结构转换为编辑草稿。
 * 通过扣除本地时区偏移将 UTC 时间平移后截取前 16 位，适配 HTML `datetime-local` 输入框格式。
 */
export function openPostPollDraft(poll: V2CreatePostPoll): PostPollDraft {
  const closes = new Date(poll.closes_at);
  const local = new Date(closes.getTime() - closes.getTimezoneOffset() * 60 * 1000);
  return {options:[...poll.options],multiple:poll.multiple,closesLocal:local.toISOString().slice(0,16)};
}

/**
 * 校验投票草稿并序列化为提交接口所需的 `V2CreatePostPoll` 负载。
 * 校验不变量：选项数量在 `[min, max]` 内、去空白后非空且互不重复、每项 UTF-8 字节数不超过规范上限，
 * 且截止时间可解析并严格晚于当前时间 `now`；任一条件不满足时返回 `undefined` 阻止提交。
 */
export function postPollPayload(draft: PostPollDraft | null, now = Date.now()): V2CreatePostPoll | undefined {
  if (!draft) return;
  const options = draft.options.map(item => item.trim());
  // 校验选项数量边界、唯一性（Set 去重比对长度）及单项非空/UTF-8 字节长度上限
  if (options.length < postPollLimits.min || options.length > postPollLimits.max || new Set(options).size !== options.length ||
      options.some(option => !option || new TextEncoder().encode(option).length > policy.max_option_bytes)) return;
  const date = new Date(draft.closesLocal);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= now) return;
  return {options,multiple:draft.multiple,closes_at:date.toISOString()};
}
