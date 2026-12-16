// 帖子草稿辅助元数据工具：负责将公开帖子及评论拼接为受体积限制的讨论摘要输入（供 AI 摘要等功能使用），
// 以及从正文 `#标签`、手动输入与图片自动标签中提取、归一化并去重最终提交的标签列表。

import 'dart:convert';

import 'post_models.dart';

/// 基于 `V2Post` 与 `V2Comment` 列表构造讨论摘要文本的便捷封装。
String discussionSummaryDraft(V2Post post, Iterable<V2Comment> comments) =>
    discussionTextDraft(
      postId: post.postId,
      visibility: post.visibility,
      content: post.content,
      comments: comments.map(
        (comment) => (postId: comment.postId, content: comment.content),
      ),
    );

/// 将主帖正文与同帖评论按双换行拼接为讨论上下文，受以下安全与容量不变量约束：
/// - 仅处理 `visibility == 'public'` 且正文非空的帖子，防止私密内容被送入摘要流程；
/// - 总 UTF-8 字节数不超过 16384，且最多追加 20 条归属同一 `postId` 的非空评论。
String discussionTextDraft({
  required int postId,
  required String visibility,
  required String content,
  required Iterable<({int postId, String content})> comments,
}) {
  final body = content.trim();
  // 非公开帖子或空正文直接返回空串，确保摘要功能不泄漏受限帖子。
  if (visibility != 'public' || body.isEmpty) return '';
  var bytes = utf8.encode(body).length;
  if (bytes > 16384) return '';
  final parts = [body];
  for (final comment in comments) {
    // `parts` 首项为主帖正文，因此长度大于 20 即表示已收集 20 条评论。
    if (parts.length > 20) break;
    final text = comment.content.trim();
    if (comment.postId != postId || text.isEmpty) continue;
    // 预留段落分隔符 `\n\n` 占用的 2 字节，确保最终拼接结果不超 16KB。
    final size = 2 + utf8.encode(text).length;
    if (bytes + size > 16384) break;
    parts.add(text);
    bytes += size;
  }
  return parts.join('\n\n');
}

/// 单条帖子草稿允许关联的最大标签数量。
const maxDraftTags = 8;

/// 汇总正文 `#标签`、手动输入标签串与图片推荐标签，按优先级去重并截断至 `maxDraftTags` 个。
List<String> draftTagNames({
  required String content,
  required String tags,
  Iterable<String> imageTags = const [],
}) {
  return _uniqueTags([
    ..._extractHashTags(content),
    ..._splitManualTags(tags),
    ...imageTags,
  ]).take(maxDraftTags).toList(growable: false);
}

/// 从正文中用 Unicode 字母/数字/下划线规则提取 `#话题` 标签。
List<String> _extractHashTags(String value) {
  return RegExp(r'#([\p{L}\p{N}_]+)', unicode: true)
      .allMatches(value)
      .map((match) => _normalizeTag(match.group(1) ?? ''))
      .where((tag) => tag.isNotEmpty)
      .toList(growable: false);
}

/// 按空白、英文逗号或中文全角逗号拆分用户手动输入的标签串。
List<String> _splitManualTags(String value) {
  return value
      .split(RegExp(r'[\s,，]+'))
      .map(_normalizeTag)
      .where((tag) => tag.isNotEmpty)
      .toList(growable: false);
}

/// 大小写不敏感去重，同时保留首次出现时的原始顺序。
List<String> _uniqueTags(Iterable<String> tags) {
  final seen = <String>{};
  final result = <String>[];
  for (final tag in tags) {
    if (seen.add(tag.toLowerCase())) result.add(tag);
  }
  return result;
}

/// 归一化单个标签：去首尾空白、剥离前导 `#`、转小写并截断至 32 个字符。
String _normalizeTag(String value) {
  final normalized = value
      .trim()
      .replaceFirst(RegExp(r'^#+'), '')
      .toLowerCase();
  if (normalized.length <= 32) return normalized;
  return normalized.substring(0, 32);
}
