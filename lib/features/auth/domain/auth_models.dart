// 认证领域数据模型与严格反序列化校验工具，涵盖令牌、OTP 申请/核验回执及登录结果分支。
// 所有工厂方法与顶层解析函数均执行防御性契约校验（非空文本、合法过期时间、安全整型用户 ID、
// 账号回显一致性），任何后端返回异常都会抛出 `FormatException`，防止非法会话写入本地存储。

import '../../../core/utils/json_utils.dart';
import '../../../core/auth/token_pair.dart';
import '../../users/domain/user_models.dart';

/// v2 会话令牌数据模型，承载访问令牌、刷新令牌、会话 ID 及各自 ISO-8601 过期时间。
class V2TokenData {
  /// 严格解析登录/刷新返回的完整会话 JSON，复用 `TokenPair.fromJson` 强校验必选字段与过期时间。
  factory V2TokenData.fromSessionJson(Map<String, dynamic> data) {
    final pair = TokenPair.fromJson(data);
    final tokens = V2TokenData(
      sessionId: pair.sessionId,
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      accessTokenExpiresAt: pair.accessTokenExpiresAt!.toIso8601String(),
      refreshTokenExpiresAt: pair.refreshTokenExpiresAt!.toIso8601String(),
    );
    return tokens;
  }

  /// 在写入本地令牌存储前再次执行完整会话校验，确保非会话工厂构造的实例也满足存储不变量。
  void validateSession() {
    TokenPair.fromJson({
      'session_id': sessionId,
      'access_token': accessToken,
      'refresh_token': refreshToken,
      'access_token_expires_at': accessTokenExpiresAt,
      'refresh_token_expires_at': refreshTokenExpiresAt,
    });
  }

  /// 构造令牌数据对象，支持宽松反序列化场景下令牌字段为空。
  V2TokenData({
    required this.sessionId,
    this.accessToken,
    this.refreshToken,
    this.accessTokenExpiresAt,
    this.refreshTokenExpiresAt,
  });

  /// 当前登录会话唯一标识。
  final String sessionId;

  /// 短期接口访问令牌（Access Token）。
  final String? accessToken;

  /// 长期刷新令牌（Refresh Token）。
  final String? refreshToken;

  /// 访问令牌过期时间（ISO-8601 字符串）。
  final String? accessTokenExpiresAt;

  /// 刷新令牌过期时间（ISO-8601 字符串）。
  final String? refreshTokenExpiresAt;

  /// 宽松反序列化令牌 JSON（允许部分可选字段缺失，供非强制完整会话场景使用）。
  factory V2TokenData.fromJson(Map<String, dynamic> json) {
    return V2TokenData(
      sessionId: toStr(json['session_id']),
      accessToken: toStrOrNull(json['access_token']),
      refreshToken: toStrOrNull(json['refresh_token']),
      accessTokenExpiresAt: toStrOrNull(json['access_token_expires_at']),
      refreshTokenExpiresAt: toStrOrNull(json['refresh_token_expires_at']),
    );
  }
}

/// OTP 发送回执模型，记录目标账号、本次核验流水 ID 及验证码过期时间。
class V2AuthOtpData {
  /// 构造 OTP 发送回执。
  V2AuthOtpData({
    required this.account,
    required this.verificationId,
    required this.expiresAt,
  });

  /// 接收验证码的账号标识（如邮箱）。
  final String account;

  /// 本次验证码流程对应的服务端核验 ID，提交校验或注册时必须回传。
  final String verificationId;

  /// 验证码过期时间（ISO-8601 字符串）。
  final String expiresAt;

  /// 从响应 JSON 解析 OTP 回执；若传入 `expectedAccount`，则强制校验回显账号匹配。
  factory V2AuthOtpData.fromJson(
    Map<String, dynamic> json, {
    String? expectedAccount,
  }) {
    return V2AuthOtpData(
      account: _requiredAccount(json['account'], expectedAccount),
      verificationId: _requiredText(json['verification_id']),
      expiresAt: _requiredExpiry(json['expires_at']),
    );
  }
}

/// OTP 校验通过回执模型，只有服务端明确返回 `verified == true` 时才允许构造。
class V2AuthOtpVerificationData {
  /// 构造 OTP 校验回执。
  V2AuthOtpVerificationData({
    required this.account,
    required this.verified,
    required this.verifiedAt,
  });

  /// 通过核验的目标账号。
  final String account;

  /// 服务端确认的已验证标记（成功解析时恒为 true）。
  final bool verified;

  /// 核验完成时间戳（ISO-8601 字符串）。
  final String verifiedAt;

  /// 解析 OTP 核验响应，严格要求 `verified` 为布尔值 true 且账号、时间格式均合法。
  factory V2AuthOtpVerificationData.fromJson(
    Map<String, dynamic> json, {
    String? expectedAccount,
  }) {
    if (json['verified'] != true) {
      throw const FormatException('Invalid authentication data');
    }
    return V2AuthOtpVerificationData(
      account: _requiredAccount(json['account'], expectedAccount),
      verified: true,
      verifiedAt: _requiredExpiry(json['verified_at']),
    );
  }
}

/// 登录接口响应的密封联合类型，穷举“直接登录成功”与“需要双因素验证”两种分支。
sealed class V2LoginResult {}

/// 直接登录成功（或完成 2FA 校验）后的结果，携带当前用户资料、会话令牌对及可选的可信设备凭证。
class V2LoginSuccess extends V2LoginResult {
  /// 构造登录成功结果。
  V2LoginSuccess({
    required this.user,
    required this.tokens,
    this.trustedDeviceProof,
  });

  /// 当前已登录用户资料。
  final V2SelfUser user;

  /// 服务端颁发的会话令牌对。
  final V2TokenData tokens;

  /// 2FA 通过后服务端签发的可信设备 Cookie 值，用于后续免二步验证登录。
  final String? trustedDeviceProof;
}

/// 账号开启双因素认证时返回的中间挑战态，前端需跳转至 2FA 页面提交动态口令或恢复码。
class V2TwoFactorRequired extends V2LoginResult {
  /// 构造双因素认证挑战信息。
  V2TwoFactorRequired({
    required this.challengeId,
    required this.account,
    required this.expiresAt,
  });

  /// 本次 2FA 挑战唯一标识。
  final String challengeId;

  /// 脱敏或展示用的登录账号名称。
  final String account;

  /// 2FA 挑战过期时间（ISO-8601 字符串）。
  final String expiresAt;
}

/// 根据响应中的布尔字段 `two_factor_required` 分发解析登录成功或 2FA 挑战模型。
V2LoginResult parseLoginResult(Map<String, dynamic> data) {
  // 强制要求显式布尔标记，避免字段缺失或类型错误导致跳过 2FA 判定
  if (data['two_factor_required'] is! bool) {
    throw const FormatException('Invalid login response');
  }
  if (data['two_factor_required'] == true) {
    return V2TwoFactorRequired(
      challengeId: _requiredText(data['challenge_id']),
      account: _requiredText(data['account']),
      expiresAt: _requiredExpiry(data['expires_at']),
    );
  }
  return parseLoginSuccess(data);
}

/// 解析直接登录成功或 2FA 完成响应，校验用户身份对象与完整会话令牌对。
V2LoginSuccess parseLoginSuccess(Map<String, dynamic> data) {
  if (data.containsKey('two_factor_required') &&
      data['two_factor_required'] != false) {
    throw const FormatException('Invalid login success');
  }
  final identity = _requiredIdentity(data['user']);
  final user = V2SelfUser.fromJson(identity);
  final tokens = V2TokenData.fromSessionJson(toMap(data['tokens']));
  return V2LoginSuccess(user: user, tokens: tokens);
}

/// 校验登录/注册返回的用户身份对象，约束 `user_id` 为正整数且不超过 JS 安全整数上限（2^53 - 1）。
Map<String, dynamic> _requiredIdentity(Object? value) {
  final identity = toMap(value);
  final id = identity['user_id'];
  if (id is! int || id < 1 || id > 9007199254740991) {
    throw const FormatException('Invalid login identity');
  }
  _requiredText(identity['username']);
  return identity;
}

/// 解析注册响应中的用户资料，并校验服务端返回的邮箱和用户名与客户端提交值严格一致。
V2SelfUser parseRegistrationUser(
  Map<String, dynamic> data, {
  required String email,
  required String username,
}) {
  final identity = _requiredIdentity(data['user']);
  _requiredAccount(identity['email'], email);
  if (identity['username'] != username.trim()) {
    throw const FormatException('Invalid authentication data');
  }
  return V2SelfUser.fromJson(identity);
}

/// 校验账号字段非空，并在指定 `expected` 时确保去空白后精确匹配。
String _requiredAccount(Object? value, String? expected) {
  final account = _requiredText(value);
  if (expected != null && account != expected.trim()) {
    throw const FormatException('Invalid authentication data');
  }
  return account;
}

/// 校验必选文本字段为非空白字符串，否则抛出 `FormatException`。
String _requiredText(Object? value) {
  if (value is! String || value.trim().isEmpty) {
    throw const FormatException('Invalid authentication data');
  }
  return value;
}

/// 校验必选时间戳字段可被 `parseSessionExpiry` 正确解析，并原样返回字符串。
String _requiredExpiry(Object? value) {
  final text = _requiredText(value);
  parseSessionExpiry(text);
  return text;
}
