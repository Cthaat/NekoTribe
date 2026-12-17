/**
 * 群组站内通知类型判断与深链查询参数解析工具。
 * 职责：识别群组帖子/评论类通知，并从通知资源字段及 `metadata` 中安全构造路由 query 对象，
 * 在元数据与资源 ID 存在冲突时主动放弃跳转参数，防止定位到错误群组或评论。
 */

/** 判断通知是否为群组评论事件（兼容按事件类型或资源类型标注）。 */
export function isGroupCommentNotice(notice: { type: string; resourceType: string | null }): boolean {
  return notice.type === 'group_comment' || notice.resourceType === 'group_comment';
}

/** 判断通知是否归属群组帖子上下文（包括群组帖子本身及群组帖子下的评论）。 */
export function isGroupPostNotice(notice: { type: string; resourceType: string | null }): boolean {
  return isGroupCommentNotice(notice) || notice.type === 'group_post' || notice.resourceType === 'group_post';
}

/**
 * 严格解析正安全整数 ID：仅接受安全正整数或无首尾空白的 1~16 位纯数字字符串，
 * 避免超出 JS 安全整数精度或接受非标准数字表示。
 */
function safeId(value: unknown): number | null {
  const id = typeof value === 'string' && value.trim() === value &&
    /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 将群组通知及其 `metadata` 转换为页面路由查询参数（`{ group, post, comment? }`）。
 * 关键不变量：必须同时具备合法的 `groupId` 与 `postId`；若评论通知中 `metadata.comment_id` 与
 * `resourceId` 同时存在且数值不一致，则返回 `null` 拒绝构造歧义目标。
 */
export function groupNotificationQuery(
  notice: { type: string; resourceType: string | null; resourceId: number | null },
  metadata: Record<string, unknown>
): Record<string, string> | null {
  if (!isGroupPostNotice(notice)) return null;
  const comment = isGroupCommentNotice(notice);
  const groupId = safeId(metadata.group_id);
  // 优先读取 metadata.post_id；仅对非评论的群组帖子通知才回退到 notice.resourceId
  const postId = safeId(metadata.post_id) ??
    (!comment && notice.resourceType === 'group_post' ? safeId(notice.resourceId) : null);
  if (groupId === null || postId === null) return null;
  // 对群组评论通知交叉核验 metadata.comment_id 与 resourceId，冲突时直接拒绝
  const cited = comment ? safeId(metadata.comment_id) : null;
  const resource = comment && notice.resourceType === 'group_comment' ? safeId(notice.resourceId) : null;
  if (resource !== null && cited !== null && resource !== cited) return null;
  const commentId = cited ?? resource;
  return { group: String(groupId), post: String(postId), ...(commentId === null ? {} : { comment: String(commentId) }) };
}
