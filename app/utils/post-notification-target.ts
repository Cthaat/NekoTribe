/**
 * 帖子与评论站内通知跳转目标解析工具。
 * 职责：从通知资源字段和 `metadata` 中安全提取目标 `postId` 与 `commentId`，
 * 在评论 ID 存在多来源冲突时降级清空 `commentId`，避免高亮或滚动到错误楼层。
 */

/**
 * 严格解析正安全整数 ID：仅允许安全正整数或无首尾空白的 1~16 位纯正整数字符串，
 * 过滤非数字、前导零、溢出或夹带空白的异常输入。
 */
export function notificationTargetId(value: unknown): number | null {
  const id = typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) &&
    value.trim() === value ? Number(value) : value;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 从普通站内通知及其 `metadata` 中解析帖子详情页所需的 `{ postId, commentId }`。
 * 解析优先级：`target_post_id` > `post_id` > `source_post_id` > `resourceId`（当 `resourceType === 'post'`）；
 * 评论定位则交叉比对 `metadata.comment_id` 与 `resourceId`，两者并存且不一致时置为 `null`。
 */
export function postNotificationTarget(
  notice: { resourceType: string | null; resourceId: number | null },
  metadata: Record<string, unknown>
): { postId: number | null; commentId: number | null } {
  const postId = notificationTargetId(metadata.target_post_id) ?? notificationTargetId(metadata.post_id) ??
    notificationTargetId(metadata.source_post_id) ??
    (notice.resourceType === 'post' ? notificationTargetId(notice.resourceId) : null);
  const cited = notificationTargetId(metadata.comment_id);
  const resource = notice.resourceType === 'comment' ? notificationTargetId(notice.resourceId) : null;
  // 若元数据引用的评论 ID 与通知主资源 ID 冲突，放弃锚定具体评论，仅跳往所属帖子
  const commentId = cited !== null && resource !== null && cited !== resource
    ? null
    : cited ?? resource;
  return { postId, commentId };
}
