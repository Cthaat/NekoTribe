// AI 助手回复元数据校验辅助函数。
// 供写作、知识库问答、群组草稿与审核建议消息解析阶段复用，
// 仅接受 `assistant` 角色且格式合法的模型版本号与配置修订号，避免非法或用户侧脏数据被展示。

// 允许字母数字开头、最长 128 字符的模型版本标识格式。
final _modelVersionPattern = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$');

/// 提取并校验 AI 助手回复的 `model_version` 字段。
///
/// 仅当 `role` 为 `'assistant'` 且 `value` 无首尾空白并匹配安全字符集时返回原值，否则返回 `null`。
String? aiModelVersion(Object? role, Object? value) =>
    role == 'assistant' &&
        value is String &&
        value.trim() == value &&
        _modelVersionPattern.hasMatch(value)
    ? value
    : null;

/// 提取并校验 AI 助手回复的 `config_revision` 字段。
///
/// 仅当 `role` 为 `'assistant'` 且 `value` 为 `1..999999999999999` 范围内的整数时返回，否则返回 `null`。
int? aiReplyConfigRevision(Object? role, Object? value) =>
    role == 'assistant' &&
        value is int &&
        value >= 1 &&
        value <= 999999999999999
    ? value
    : null;
