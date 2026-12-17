/**
 * 帖子转发（Repost）计数乐观更新与安全回滚工具。
 * 职责：在发起转发请求前先将前端转发数 +1，并返回一个带幂等守卫的回滚闭包，
 * 确保仅在计数未被期间的接口刷新覆盖时才恢复旧值。
 */
import type { PostVM } from '../types/posts';

/** 按帖子 ID 对状态树中的帖子视图模型执行不可变更新的补丁函数签名。 */
type PatchPost = (id: number, change: (post: PostVM) => PostVM) => void;

/**
 * 执行转发数乐观 +1 并返回失败回滚函数。
 * 关键不变量：回滚时比对当前 `retweets === previous + 1`，若期间时间线刷新已写入服务端权威计数则跳过回滚。
 */
/** Restore only the optimistic count if a refresh hasn't already replaced it. */
export function beginRepost(id: number, patch: PatchPost) {
  let previous: number | undefined;
  patch(id, post => {
    previous = post.counts.retweets;
    return { ...post, counts: { ...post.counts, retweets: previous + 1 } };
  });
  // 仅当当前值仍等于本次乐观递增结果时才回退，避免覆盖并发刷新得到的最新数据
  return () => patch(id, post => previous !== undefined && post.counts.retweets === previous + 1
    ? { ...post, counts: { ...post.counts, retweets: previous } }
    : post);
}
