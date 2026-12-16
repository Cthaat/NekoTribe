// 会话令牌对模型与严格的 RFC3339 过期时间解析逻辑。
// 供 `TokenStore` 与 `ApiClient` 共享，用于在登录、刷新和本地持久化边界校验会话凭据完整性。

/// 一次登录会话对应的访问令牌、刷新令牌及会话元数据。
class TokenPair {
  /// 构造不可变令牌对；过期时间缺省时表示调用方不强制本地过期判断。
  const TokenPair({
    required this.accessToken,
    required this.refreshToken,
    required this.sessionId,
    this.accessTokenExpiresAt,
    this.refreshTokenExpiresAt,
  });

  /// 用于接口鉴权的短期 Bearer 访问令牌。
  final String accessToken;

  /// 用于换取新访问令牌的长期刷新令牌。
  final String refreshToken;

  /// 服务端颁发的会话唯一标识，同时也作为本地存储的提交标记。
  final String sessionId;

  /// 访问令牌的过期时间点（UTC 或带时区偏移解析结果）。
  final DateTime? accessTokenExpiresAt;

  /// 刷新令牌的过期时间点，必须严格晚于 `accessTokenExpiresAt`。
  final DateTime? refreshTokenExpiresAt;

  /// 从服务端会话 JSON 响应构造 `TokenPair`，并强制校验字段非空与过期时间先后关系。
  factory TokenPair.fromJson(Map<String, dynamic> data) {
    final accessExpiry = parseSessionExpiry(data['access_token_expires_at']);
    final refreshExpiry = parseSessionExpiry(data['refresh_token_expires_at']);
    // 刷新令牌的有效期必须严格晚于访问令牌，防止异常或篡改响应写入无效会话。
    if (!refreshExpiry.isAfter(accessExpiry)) {
      throw const FormatException('Invalid session expiry order');
    }
    return TokenPair(
      accessToken: _text(data['access_token']),
      refreshToken: _text(data['refresh_token']),
      sessionId: _text(data['session_id']),
      accessTokenExpiresAt: accessExpiry,
      refreshTokenExpiresAt: refreshExpiry,
    );
  }

  /// 判断访问令牌是否已超过本地记录的过期时间。
  bool get isAccessExpired =>
      accessTokenExpiresAt != null &&
      DateTime.now().isAfter(accessTokenExpiresAt!);

  /// 判断刷新令牌是否已超过本地记录的过期时间。
  bool get isRefreshExpired =>
      refreshTokenExpiresAt != null &&
      DateTime.now().isAfter(refreshTokenExpiresAt!);
}

/// 校验必填字符串字段为非空白文本，否则抛出 `FormatException`。
String _text(Object? value) {
  if (value is! String || value.trim().isEmpty) {
    throw const FormatException('Invalid session data');
  }
  return value;
}

/// 严格解析 RFC3339 格式的会话过期时间戳（支持 `Z` 或 `±HH:MM` 时区偏移）。
///
/// 相比直接使用 `DateTime.tryParse`，此处额外验证日历日期与时分秒上界，
/// 防止诸如 2 月 30 日等非法日期被 Dart 静默进位为有效时间。
DateTime parseSessionExpiry(Object? value) {
  final text = _text(value);
  final parts = RegExp(
    r'^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$',
  ).firstMatch(text);
  if (parts == null) throw const FormatException('Invalid session expiry');
  final year = int.parse(parts[1]!),
      month = int.parse(parts[2]!),
      day = int.parse(parts[3]!);
  // 利用 DateTime.utc(year, month + 1, 0).day 获取该年该月真实天数（含闰年处理），并校验时分秒与时区偏移边界。
  if (month < 1 ||
      month > 12 ||
      day < 1 ||
      day > DateTime.utc(year, month + 1, 0).day ||
      int.parse(parts[4]!) > 23 ||
      int.parse(parts[5]!) > 59 ||
      int.parse(parts[6]!) > 59 ||
      (parts[8] != null &&
          (int.parse(parts[8]!) > 23 || int.parse(parts[9]!) > 59))) {
    throw const FormatException('Invalid session expiry');
  }
  final parsed = DateTime.tryParse(text);
  if (parsed == null) throw const FormatException('Invalid session expiry');
  return parsed;
}
