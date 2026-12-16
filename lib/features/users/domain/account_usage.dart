// 账号资源用量快照与账号导出格式定义（领域层）。
// 负责将 `/users/me/usage` 的嵌套响应解码为不可变记录 `AccountUsage`，
// 并定义个人数据导出支持的格式及其对应本地文件扩展名。

import '../../../core/utils/json_utils.dart';

/// 当前账号资源用量快照记录。
///
/// - `usedUnits` / `limitUnits`：窗口期内 AI 已用/上限额度，不限量或未启用配额时可为 `null`；
/// - `windowSeconds`：AI 配额统计滚动窗口时长（秒）；
/// - `mediaBytes` / `mediaFiles`：已上传媒体总字节数与文件数；
/// - `conversations`：AI 历史会话总数。
typedef AccountUsage = ({
  int? usedUnits,
  int? limitUnits,
  int windowSeconds,
  int mediaBytes,
  int mediaFiles,
  int conversations,
});

/// 将 `/users/me/usage` 的 `data` 对象解码为 `AccountUsage` 记录。
AccountUsage decodeAccountUsage(Object? value) {
  final data = toMap(value);
  final quota = toMap(data['ai_quota']);
  final media = toMap(data['media']);
  final history = toMap(data['ai_history']);
  return (
    usedUnits: quota['used_units'] as int?,
    limitUnits: quota['limit_units'] as int?,
    windowSeconds: quota['window_seconds'] as int,
    mediaBytes: media['bytes'] as int,
    mediaFiles: media['files'] as int,
    conversations: history['conversations'] as int,
  );
}

/// 账号数据导出支持的文件格式（`name` 用作查询参数，`extension` 用作保存文件后缀）。
enum AccountExportFormat {
  json('json'),
  markdown('md');

  const AccountExportFormat(this.extension);

  /// 本地落盘文件扩展名（不含前导点号）。
  final String extension;
}
