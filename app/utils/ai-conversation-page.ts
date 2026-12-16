/**
 * AI 会话列表游标分页结果校验工具。
 * 用于防御后端返回异常页大小、乱序/重复/越界会话 ID 或不匹配的下一页游标，避免前端无限分页循环或列表重复渲染。
 */

/**
 * 校验单页 AI 会话 ID 列表及其翻页游标的不变量，校验通过后返回规范化的下一页游标。
 * 不变量：
 * 1. 单页条目数不超过 50；
 * 2. 所有 ID 必须为非空字符串，且在字典序上严格大于上一条（首条需严格大于请求游标 `cursor`）；
 * 3. `next` 为 null 表示到达末页；否则当前页必须非空，且 `next` 必须严格等于本页末条 ID。
 */
export function validateAiConversationPage(
  ids: readonly unknown[],
  cursor: string | null,
  next: unknown,
): string | null {
  // 限制单页最大条目数为 50，防止异常大响应拖垮渲染。
  if (ids.length > 50) throw new Error('Invalid AI conversation page size');
  let lastId = cursor;
  for (const id of ids) {
    // 要求 ID 严格单调递增，避免因游标回退导致重复拉取与死循环。
    if (typeof id !== 'string' || !id || (lastId !== null && id <= lastId)) {
      throw new Error('Invalid AI conversation order');
    }
    lastId = id;
  }
  if (next === null) return null;
  // 非末页时下一页游标必须精准指向本页最后一条记录的 ID。
  if (!ids.length || typeof next !== 'string' || next !== lastId) {
    throw new Error('Invalid AI conversation cursor');
  }
  return next;
}
