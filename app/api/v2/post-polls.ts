// 帖子投票（Poll）V2 API 客户端与回执校验器：同时兼容社区主站帖子与群组帖子投票，
// 提供投票状态查询、提交投票及发帖创建投票回执校验（被 posts.ts 与 groups.ts 共同引用）。
import type { V2CreatePostPoll, V2PostPoll } from '@/types/v2';
import { v2RequestData } from './client';

// 根据是否传入 groupId 组装主站帖子或群组帖子的投票端点路径
function pollPath(postId: number, groupId?: number): string {
  return groupId === undefined ? `/api/v2/posts/${postId}/poll` : `/api/v2/groups/${groupId}/posts/${postId}/poll`;
}

// 校验投票响应主键与必需结构字段（关闭状态、选项数组与个人已选项数组）
function validatePoll(poll: V2PostPoll, expected: number): V2PostPoll {
  if (!poll || poll.poll_id !== expected || typeof poll.closed !== 'boolean' || !Array.isArray(poll.options) ||
      !Array.isArray(poll.my_option_ids)) throw new Error('Invalid post poll response');
  return poll;
}

// 校验发帖回执中附带的投票对象是否与提交配置一致：核对多选开关、截止时间戳等价、选项序号（1 起步）及裁剪后文本
export function confirmsCreatedPoll(poll: V2PostPoll | undefined, submitted: V2CreatePostPoll): boolean {
  return !!poll && Number.isSafeInteger(poll.poll_id) && poll.poll_id > 0 && poll.multiple === submitted.multiple &&
    Date.parse(poll.closes_at) === Date.parse(submitted.closes_at) && Array.isArray(poll.options) &&
    poll.options.length === submitted.options.length &&
    submitted.options.every((option,index) => poll.options[index]?.option_id === index+1 && poll.options[index]?.text === option.trim());
}

// 查询指定帖子的最新投票结果与个人已投选项，并断言返回 poll_id 与预期一致
export async function v2GetPostPoll(postId: number, groupId: number | undefined, expected: number, signal: AbortSignal) {
  return validatePoll(await v2RequestData<V2PostPoll>(pollPath(postId,groupId),{signal}),expected);
}

// 提交投票选择（支持单选或多选 option_ids），并验证回执的 my_option_ids 与本次提交集合完全一致
export async function v2VotePostPoll(postId: number, groupId: number | undefined, expected: number, choices: number[], signal: AbortSignal) {
  const poll = validatePoll(await v2RequestData<V2PostPoll,{option_ids:number[]}>(`${pollPath(postId,groupId)}/vote`,
    {method:'POST',body:{option_ids:choices},signal}),expected);
  if (poll.my_option_ids.length !== choices.length || !choices.every(id=>poll.my_option_ids.includes(id))) throw new Error('Invalid vote receipt');
  return poll;
}
