// 宽松 JSON 字段类型安全转换工具集。
// 供各业务模块 DTO 的 `fromJson` 工厂解析动态接口数据时统一做容错转换，
// 避免后端返回数字/字符串/布尔混排或空值时触发运行时类型转换异常。

/// 将动态值宽松转换为 `int`：支持 `int`、`num` 截断、可解析整数字符串以及 `bool`（1/0）。
int? toInt(dynamic v) {
  if (v == null) return null;
  if (v is int) return v;
  if (v is num) return v.toInt();
  if (v is String) return int.tryParse(v);
  if (v is bool) return v ? 1 : 0;
  return null;
}

/// 将动态值宽松转换为 `double`：支持 `num` 与可解析浮点数字符串，其余返回 `null`。
double? toDouble(dynamic v) {
  if (v == null) return null;
  if (v is double) return v;
  if (v is num) return v.toDouble();
  if (v is String) return double.tryParse(v);
  return null;
}

/// 将动态值宽松转换为 `bool`：支持 `bool`、非零数值及大小写无关的 `true/1/yes`、`false/0/no`。
bool toBool(dynamic v, {bool defaultValue = false}) {
  if (v == null) return defaultValue;
  if (v is bool) return v;
  if (v is num) return v != 0;
  if (v is String) {
    final lower = v.toLowerCase();
    if (lower == 'true' || lower == '1' || lower == 'yes') return true;
    if (lower == 'false' || lower == '0' || lower == 'no') return false;
  }
  return defaultValue;
}

/// 将动态值安全转换为非空 `String`，`null` 时回落为 `defaultValue`。
String toStr(dynamic v, {String defaultValue = ''}) {
  if (v == null) return defaultValue;
  if (v is String) return v;
  return v.toString();
}

/// 将动态值转换为可空 `String`，`null` 或空字符串均归一为 `null`。
String? toStrOrNull(dynamic v) {
  if (v == null) return null;
  if (v is String) return v.isEmpty ? null : v;
  return v.toString();
}

/// 将 `DateTime` 或 ISO 8601 字符串解析为 `DateTime`，非法或缺失时返回 `null`。
DateTime? toDateTime(dynamic v) {
  if (v == null) return null;
  if (v is DateTime) return v;
  if (v is String) return DateTime.tryParse(v);
  return null;
}

/// 将动态列表按 `mapper` 映射为强类型 `List<T>`，非 `List` 或 `null` 时返回空列表。
List<T> toList<T>(dynamic v, T Function(dynamic item) mapper) {
  if (v == null) return <T>[];
  if (v is List) {
    return v.map(mapper).toList();
  }
  return <T>[];
}

/// 将动态对象安全转换为 `Map<String, dynamic>`，非 `Map` 时返回空映射表。
Map<String, dynamic> toMap(dynamic v) {
  if (v is Map<String, dynamic>) return v;
  if (v is Map) return Map<String, dynamic>.from(v);
  return <String, dynamic>{};
}
