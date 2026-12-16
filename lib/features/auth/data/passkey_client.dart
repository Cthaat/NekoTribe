// 跨平台 Passkey（WebAuthn/FIDO2）客户端封装，负责调用底层 `passkeys` 插件与系统认证器交互。
// 上游由登录页与账号安全设置页经 `AuthRepository` 传入服务端挑战 JSON，输出标准化凭证 JSON；
// 在 Windows 桌面端额外校验 RP ID 与当前 HTTPS API 域名的从属关系，避免 Windows Hello 绑定错误来源。

import 'package:flutter/foundation.dart';
import 'package:passkeys/authenticator.dart';
import 'package:passkeys/types.dart';

/// 封装系统 Passkey 注册与认证调用，并处理平台可用性判断与 Windows RP 域名校验。
class PasskeyClient {
  /// 注入动态读取当前 API Base URL 的回调（用于运行时环境切换后校验 Windows RP 域名）。
  PasskeyClient({required String Function() readApiBaseUrl})
    : _readApiBaseUrl = readApiBaseUrl;

  final String Function() _readApiBaseUrl;
  final _authenticator = PasskeyAuthenticator();

  /// 当前运行平台是否支持 Passkey（支持 Web、Android、iOS、macOS、Windows，不支持 Linux）。
  bool get isSupported =>
      kIsWeb ||
      const {
        TargetPlatform.android,
        TargetPlatform.iOS,
        TargetPlatform.macOS,
        TargetPlatform.windows,
      }.contains(defaultTargetPlatform);

  /// 根据后端下发的 WebAuthn 注册选项拉起系统认证器创建新 Passkey 凭证并返回序列化结果。
  Future<Map<String, dynamic>> create(Map<String, dynamic> options) async {
    final request = RegisterRequestType.fromJson(options);
    _checkWindowsDomain(request.relyingParty.id);
    final credential = await _authenticator.register(request);
    return credential.toJson();
  }

  /// 根据后端下发的 WebAuthn 认证选项拉起系统认证器完成签名断言并返回序列化结果。
  Future<Map<String, dynamic>> authenticate(
    Map<String, dynamic> options,
  ) async {
    final request = AuthenticateRequestType.fromJson(options);
    _checkWindowsDomain(request.relyingPartyId);
    final credential = await _authenticator.authenticate(request);
    return credential.toJson();
  }

  /// Windows 端专用安全校验：确保 API 端点为 HTTPS 且主机名与 RP ID 相同或为其合法子域名。
  void _checkWindowsDomain(String rpId) {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.windows) return;
    // Windows Hello uses the supplied RP ID to construct the credential origin.
    final endpoint = Uri.tryParse(_readApiBaseUrl());
    final host = endpoint?.host.toLowerCase();
    final domain = rpId.toLowerCase();
    // 仅允许精确匹配或带点号边界的子域名匹配（避免如 evil-example.com 绕过 example.com）
    if (endpoint?.scheme != 'https' ||
        host == null ||
        domain.isEmpty ||
        (host != domain &&
            !(domain.contains('.') && host.endsWith('.$domain')))) {
      throw DomainNotAssociatedException(null);
    }
  }
}
