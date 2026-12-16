// 账号高危安全操作响应校验与领域模型（领域层）。
// 覆盖两步验证（2FA）初始化、确认启用、停用与账号永久注销的响应信封与数据结构强校验，
// 供 `UsersApi` 消费；对 TOTP 密钥、`otpauth://` 参数、恢复码格式与删除回执实施严格零信任断言。

import '../../../core/utils/auth_input.dart';

// 统一抛出格式异常，拒绝任何不符合安全协议约束的响应载荷。
Never _invalid() =>
    throw const FormatException('Invalid security action response');
Map<String, dynamic> _record(Object? value) {
  if (value is! Map<String, dynamic>) _invalid();
  return value;
}

String _text(Object? value) {
  if (value is! String || trimAuthInput(value).isEmpty) _invalid();
  return value;
}

/// 校验账号安全接口（2FA 与注销）的统一响应信封：
/// 必须满足 `code == 200`、不含 `error: true`、包含 `meta` 与非空 `message`，且 `data` 为字典。
void validateSecurityActionEnvelope(Object? value) {
  final body = _record(value);
  if (body['code'] is! num ||
      body['code'] != 200 ||
      !body.containsKey('meta') ||
      (body.containsKey('error') && body['error'] != false)) {
    _invalid();
  }
  _text(body['message']);
  if (body['meta'] != null) {
    final meta = _record(body['meta']);
    if (meta['has_next'] != null && meta['has_next'] is! bool) _invalid();
  }
  _record(body['data']);
}

// 严格校验 TOTP 配置链接（`otpauth://totp/NekoTribe:<account>?...`）：
// 禁止非可见 ASCII 或反斜杠，校验标签前缀，并强制核对 secret/issuer/algorithm/digits/period
// 五项标准参数均唯一出现且与预期完全一致，防止注入恶意验证器参数。
String _factorUri(Object? value, String secret) {
  final uri = _text(value);
  if (RegExp(r'[^\x21-\x7e]|\\').hasMatch(uri)) _invalid();
  final match = RegExp(r'^otpauth://totp/([^/?#]+)\?([^#]*)$').firstMatch(uri);
  if (match == null) _invalid();
  try {
    final label = Uri.decodeComponent(match.group(1)!);
    if (!label.startsWith('NekoTribe:') ||
        trimAuthInput(label.substring('NekoTribe:'.length)).isEmpty) {
      _invalid();
    }
    // 手动收集重复键列表，避免 `Uri.queryParameters` 静默覆盖重复参数绕过校验。
    final parameters = <String, List<String>>{};
    for (final item in match.group(2)!.split('&')) {
      final separator = item.indexOf('=');
      if (separator < 0) _invalid();
      final key = Uri.decodeQueryComponent(item.substring(0, separator));
      final value = Uri.decodeQueryComponent(item.substring(separator + 1));
      parameters.putIfAbsent(key, () => []).add(value);
    }
    for (final entry in {
      'secret': secret,
      'issuer': 'NekoTribe',
      'algorithm': 'SHA1',
      'digits': '6',
      'period': '30',
    }.entries) {
      final actual = parameters[entry.key];
      if (actual == null ||
          actual.length != 1 ||
          actual.single != entry.value) {
        _invalid();
      }
    }
  } catch (_) {
    _invalid();
  }
  return uri;
}

/// 两步验证初始化回执，包含 32 位 RFC 4648 Base32 密钥及已校验的 `otpauth://` 二维码链接。
class V2TwoFactorSetupData {
  const V2TwoFactorSetupData._(this.secret, this.otpauthUrl);
  final String secret;
  final String otpauthUrl;

  /// 解析并校验 32 字符 Base32 `secret` 及与其绑定的 `otpauth_url`。
  factory V2TwoFactorSetupData.fromJson(Object? value) {
    final data = _record(value);
    final secret = _text(data['secret']);
    if (secret.length != 32 || !RegExp(r'^[A-Z2-7]{32}$').hasMatch(secret)) {
      _invalid();
    }
    return V2TwoFactorSetupData._(
      secret,
      _factorUri(data['otpauth_url'], secret),
    );
  }
}

/// 两步验证确认启用回执，包含固定 10 组 `XXXXX-XXXXX-XXXXX` Base32 格式一次性恢复码。
class V2TwoFactorConfirmData {
  V2TwoFactorConfirmData._(this.recoveryCodes);
  bool get enabled => true;
  final List<String> recoveryCodes;

  /// 校验 `enabled == true` 且 10 个恢复码均符合分段 Base32 规范后构造不可变列表。
  factory V2TwoFactorConfirmData.fromJson(Object? value) {
    final data = _record(value);
    final codes = data['recovery_codes'];
    if (data['enabled'] != true || codes is! List || codes.length != 10) {
      _invalid();
    }
    final decoded = codes.map((Object? code) {
      if (code is! String ||
          code.length != 17 ||
          !RegExp(r'^[A-Z2-7]{5}-[A-Z2-7]{5}-[A-Z2-7]{5}$').hasMatch(code)) {
        _invalid();
      }
      return code;
    });
    return V2TwoFactorConfirmData._(List.unmodifiable(decoded));
  }
}

/// 两步验证停用确认回执，仅接受服务端显式返回 `enabled: false`。
class V2TwoFactorDisabledData {
  const V2TwoFactorDisabledData._();
  bool get enabled => false;
  factory V2TwoFactorDisabledData.fromJson(Object? value) {
    if (_record(value)['enabled'] != false) _invalid();
    return const V2TwoFactorDisabledData._();
  }
}

/// 账号永久注销确认回执，校验 `deleted == true` 且 `user_id` 为 JS 安全正整数。
class V2AccountDeletionData {
  const V2AccountDeletionData._(this.userId);
  bool get deleted => true;
  final int userId;
  factory V2AccountDeletionData.fromJson(Object? value) {
    final data = _record(value);
    final id = data['user_id'];
    if (data['deleted'] != true ||
        id is! num ||
        !id.isFinite ||
        id <= 0 ||
        id > 9007199254740991 ||
        id != id.toInt()) {
      _invalid();
    }
    return V2AccountDeletionData._(id.toInt());
  }
}
