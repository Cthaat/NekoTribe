// 群组创建与编辑表单的静态枚举常量及标签草稿规范化工具。
// 供群组设置与创建界面复用，保证前端选项与标签格式满足后端字段约束（最多 8 个去重标签、单标签最长 50 字符）。

/// 群组可选隐私级别列表，与后端 `privacy` 枚举值保持一致。
const groupPrivacyValues = ['public', 'private', 'secret'];

/// 群组可选兴趣分类列表，对应后端 `category` 字段取值。
const groupCategoryValues = [
  'tech',
  'game',
  'music',
  'art',
  'life',
  'study',
  'work',
  'other',
];

/// 群组发帖权限策略列表（全员可发、版主及以上、仅管理员）。
const groupPostPermissionValues = ['all', 'moderator_up', 'admin_only'];

/// 将用户以空白或中英文逗号分隔输入的标签文本解析为规范化标签列表。
/// 会去除空串与重复项，保留首次出现顺序，并在达到 8 个标签上限时提前截断。
List<String> groupDraftTags(String value) {
  final seen = <String>{};
  final result = <String>[];
  // 支持空格、换行、英文逗号与中文逗号混用分隔。
  for (final raw in value.split(RegExp(r'[\s,，]+'))) {
    final tag = _normalizeGroupTag(raw);
    if (tag.isEmpty || !seen.add(tag)) continue;
    result.add(tag);
    // 遵循群组标签数量上限，超出部分直接忽略。
    if (result.length >= 8) break;
  }
  return result;
}

/// 规范化单个群组标签：去除首尾空白、剥离前导 `#`、统一小写并截断至最多 50 字符。
String _normalizeGroupTag(String value) {
  final normalized = value
      .trim()
      .replaceFirst(RegExp(r'^#+'), '')
      .toLowerCase();
  if (normalized.length <= 50) return normalized;
  return normalized.substring(0, 50);
}
