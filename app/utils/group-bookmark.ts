/**
 * 群组帖子本地书签工具。
 * 职责：生成按账号、群组与帖子三维隔离的书签存储键，并提供带异常回滚保证的书签切换逻辑，
 * 确保内存映射与浏览器持久化存储（如 localStorage）之间始终一致。
 */

/** 生成群组帖子书签在 Storage 中的唯一键，隔离不同账号与群组下的数据。 */
export const groupBookmarkKey = (account: number, group: number, post: number) =>
  `nekotribe.group-bookmark.${account}.${group}.${post}`;

/**
 * 切换指定书签状态并同步持久化到 `storage()`。
 * 先乐观更新内存中的 `marks[key]`；若写入或删除存储失败（如配额耗尽或禁用存储），
 * 立即回滚内存状态到切换前的值并重新抛出原始异常。
 */
export function toggleGroupBookmark(marks: Record<string, boolean>, key: string, storage: () => Storage) {
  const before = !!marks[key];
  marks[key] = !before;
  try {
    if (before) storage().removeItem(key);
    else storage().setItem(key, '1');
  } catch (error) {
    // 持久化失败时恢复原状态，保证 UI 展示与真实存储不发生分叉
    marks[key] = before;
    throw error;
  }
}
