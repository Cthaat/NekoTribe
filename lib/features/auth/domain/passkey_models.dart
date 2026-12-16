// Passkey（WebAuthn）挑战与已注册凭证领域模型定义。
// 在数据进入平台认证器或安全设置列表前执行严格的 Base64URL 标识与时间字段校验，
// 防止格式异常的响应导致原生 WebAuthn 插件崩溃或列表渲染出错。

import '../../../core/utils/json_utils.dart';

/// 抽象系统 Passkey 认证器交互签名：输入服务端挑战选项 JSON，返回认证器签名的凭证 JSON。
typedef PasskeyPrompt =
    Future<Map<String, dynamic>> Function(Map<String, dynamic> options);

/// 服务端下发的单次 Passkey 注册或认证挑战，绑定挑战 ID 与 WebAuthn 原始选项对象。
class PasskeyChallenge {
  /// 构造 Passkey 挑战对象。
  const PasskeyChallenge(this.id, this.options);

  /// 解析并校验挑战响应：要求 `challenge_id` 为 43 位无填充 Base64URL 且 `options.challenge` 为字符串。
  factory PasskeyChallenge.fromJson(Map<String, dynamic> json) {
    final id = json['challenge_id'];
    final options = toMap(json['options']);
    if (id is! String ||
        !RegExp(r'^[A-Za-z0-9_-]{43}$').hasMatch(id) ||
        options['challenge'] is! String) {
      throw const FormatException('Invalid Passkey challenge');
    }
    return PasskeyChallenge(id, options);
  }

  /// 服务端生成的单次挑战流水 ID，用于后续校验请求关联服务端状态。
  final String id;

  /// 透传给平台 Passkey 认证器的 WebAuthn PublicKeyCredentialCreation/RequestOptions 字典。
  final Map<String, dynamic> options;
}

/// 账号已绑定的单个 Passkey 凭证元信息模型，用于安全设置页展示与解绑操作。
class PasskeyCredential {
  /// 构造 Passkey 凭证记录。
  const PasskeyCredential({
    required this.id,
    required this.label,
    required this.createdAt,
    required this.lastUsedAt,
  });

  /// 解析并校验凭证 JSON；约束凭证 ID 为 1~1364 位 Base64URL（对应 WebAuthn 1023 字节上限）且时间字段合法。
  factory PasskeyCredential.fromJson(Map<String, dynamic> json) {
    final id = json['credential_id'];
    final label = json['label'];
    final createdAt = toDateTime(json['created_at']);
    final rawLastUsedAt = json['last_used_at'];
    final lastUsedAt = toDateTime(rawLastUsedAt);
    // 若服务端返回了非空的 last_used_at 但无法解析为合法时间，同样按契约异常拒绝
    if (id is! String ||
        !RegExp(r'^[A-Za-z0-9_-]{1,1364}$').hasMatch(id) ||
        label is! String ||
        createdAt == null ||
        (rawLastUsedAt != null && lastUsedAt == null)) {
      throw const FormatException('Invalid Passkey credential');
    }
    return PasskeyCredential(
      id: id,
      label: label,
      createdAt: createdAt,
      lastUsedAt: lastUsedAt,
    );
  }

  /// Base64URL 编码的 WebAuthn 凭证唯一标识。
  final String id;

  /// 用户自定义或默认生成的设备备注名称。
  final String label;

  /// 凭证创建时间。
  final DateTime createdAt;

  /// 最近一次用于登录的时间；从未用于登录时为 null。
  final DateTime? lastUsedAt;
}
