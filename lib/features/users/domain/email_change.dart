// 账号换绑邮箱响应校验与领域模型（领域层）。
// 供 `UsersApi.updateEmail` 使用，对 `/users/me/email` 的外层信封及回执数据进行零容错校验，
// 确保服务端确认的新邮箱与客户端提交的 `expectedEmail` 严格一致且验证时间格式合法。

import '../../../core/auth/token_pair.dart';

// 统一抛出格式异常，避免非法或被篡改的换绑响应静默通过。
Never _invalid() =>
    throw const FormatException('Invalid email change response');

Map<String, dynamic> _record(Object? value) {
  if (value is! Map<String, dynamic>) _invalid();
  return value;
}

String _text(Object? value) {
  if (value is! String || value.trim().isEmpty) _invalid();
  return value;
}

/// 校验换绑邮箱接口的外层响应信封（要求 `code == 200`、非错误态、非空 `message` 及合法 `meta`）。
void validateEmailChangeEnvelope(Object? value) {
  final body = _record(value);
  if (body['code'] is! num ||
      body['code'] != 200 ||
      body['error'] == true ||
      !body.containsKey('meta')) {
    _invalid();
  }
  _text(body['message']);
  if (body['meta'] != null) {
    final meta = _record(body['meta']);
    if (meta['has_next'] != null && meta['has_next'] is! bool) _invalid();
  }
}

/// 换绑邮箱成功后的确认回执（新邮箱与已验证时间戳）。
class V2EmailChangeData {
  const V2EmailChangeData({required this.email, required this.verifiedAt});

  /// 服务端确认生效的新邮箱地址。
  final String email;

  /// 邮箱完成验证的 ISO-8601 时间字符串。
  final String verifiedAt;

  /// 解析并校验换绑回执：断言返回 `email` 与 `expectedEmail.trim()` 完全一致，
  /// 并复用 `parseSessionExpiry` 验证 `email_verified_at` 为合法时间格式。
  factory V2EmailChangeData.fromJson(
    Object? value, {
    required String expectedEmail,
  }) {
    final data = _record(value);
    final email = _text(data['email']);
    if (email != expectedEmail.trim()) _invalid();
    final at = _text(data['email_verified_at']);
    try {
      parseSessionExpiry(at);
    } catch (_) {
      _invalid();
    }
    return V2EmailChangeData(email: email, verifiedAt: at);
  }
}
