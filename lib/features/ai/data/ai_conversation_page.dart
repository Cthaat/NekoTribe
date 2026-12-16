// AI 会话列表分页响应校验工具。
// 负责验证单页条数上限、会话 ID 严格字典序递增以及下一页游标与末条记录的一致性，
// 供群组草稿和审核建议等分页拉取 AI 会话历史的接口复用，防止异常响应导致死循环翻页。

/// 校验 AI 会话分页结果并返回经过验证的下一页游标。
///
/// `ids` 对应当前页的会话 ID 序列，`cursor` 为本次请求传入的 `after_id`，
/// `next` 为服务端返回的 `next_cursor`。
/// 当页大小超过 50、ID 为空或未严格递增、或 `next` 与末条 ID 不一致时抛出 `FormatException`。
String? validateAiConversationPage(
  Iterable<String?> ids,
  String? cursor,
  Object? next,
) {
  // 服务端分页协议约定单页最多返回 50 条会话记录。
  if (ids.length > 50) {
    throw const FormatException('Invalid AI conversation page size');
  }
  // 校验本页 ID 非空，且必须严格大于上一页末尾游标及前一条 ID，保证翻页单调前进。
  var lastId = cursor;
  for (final id in ids) {
    if (id == null ||
        id.isEmpty ||
        (lastId != null && id.compareTo(lastId) <= 0)) {
      throw const FormatException('Invalid AI conversation order');
    }
    lastId = id;
  }
  if (next == null) return null;
  // 若存在下一页游标，则当前页不能为空且游标必须精确锚定到本页最后一条会话 ID。
  if (ids.isEmpty || next is! String || next != lastId) {
    throw const FormatException('Invalid AI conversation cursor');
  }
  return next;
}
