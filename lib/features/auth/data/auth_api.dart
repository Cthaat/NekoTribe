// 认证领域 HTTP 接口封装层，负责对接后端 v2 认证、Passkey、GitHub OAuth、双因素认证与会话管理端点。
// 本文件仅承担请求组装、可信设备 Cookie 透传与响应反序列化，不直接持久化登录令牌；
// 会话并发控制与令牌写入统一由上游 `AuthRepository` 协调，底层网络与版本追踪依赖 `ApiClient`。

import 'package:dio/dio.dart' show CancelToken;
import 'package:flutter/foundation.dart' show kIsWeb;

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../../users/domain/user_models.dart';
import '../domain/auth_models.dart';
import '../domain/github_oauth_models.dart';
import '../domain/passkey_models.dart';

/// 认证相关 REST 接口客户端，封装匿名登录流与已认证账号安全管理请求。
class AuthApi {
  /// 使用共享 `ApiClient` 实例构造认证接口客户端。
  AuthApi(this._client);

  final ApiClient _client;

  /// 请求发送一次性验证码（OTP），`purpose` 区分注册、找回密码等业务场景，默认走邮箱通道。
  Future<V2AuthOtpData> requestOtp({
    required String account,
    required String purpose,
    String channel = 'email',
  }) {
    return _client.requestData<V2AuthOtpData>(
      ApiPaths.authOtp,
      method: 'POST',
      data: {'account': account, 'type': purpose, 'channel': channel},
      sendAuth: false,
      decode: (data) =>
          V2AuthOtpData.fromJson(toMap(data), expectedAccount: account),
    );
  }

  /// 提交一次性验证码进行服务端核验，并校验回执中的账号与请求账号一致。
  Future<V2AuthOtpVerificationData> verifyOtp({
    required String account,
    required String purpose,
    required String verificationId,
    required String code,
  }) {
    return _client.requestData<V2AuthOtpVerificationData>(
      ApiPaths.authOtpVerification,
      method: 'POST',
      data: {
        'account': account,
        'type': purpose,
        'verification_id': verificationId,
        'code': code,
      },
      sendAuth: false,
      decode: (data) => V2AuthOtpVerificationData.fromJson(
        toMap(data),
        expectedAccount: account,
      ),
    );
  }

  /// 使用已通过核验的 `verificationId` 完成新用户注册，仅在可选资料字段非空时随请求提交。
  Future<V2SelfUser> register({
    required String email,
    required String username,
    required String displayName,
    required String password,
    required String confirmPassword,
    required String verificationId,
    required bool agreeToTerms,
    String? bio,
    String? location,
    String? phone,
    String? birthDate,
  }) {
    return _client.requestData<V2SelfUser>(
      ApiPaths.authRegistration,
      method: 'POST',
      data: {
        'email': email,
        'username': username,
        'password': password,
        'confirm_password': confirmPassword,
        'display_name': displayName,
        if (bio != null && bio.isNotEmpty) 'bio': bio,
        if (location != null && location.isNotEmpty) 'location': location,
        if (phone != null && phone.isNotEmpty) 'phone': phone,
        if (birthDate != null && birthDate.isNotEmpty) 'birth_date': birthDate,
        'verification_id': verificationId,
        'agree_to_terms': agreeToTerms,
      },
      sendAuth: false,
      decode: (data) =>
          parseRegistrationUser(toMap(data), email: email, username: username),
    );
  }

  /// 账号密码登录，透传可信设备凭证并在响应中区分直接登录成功或触发 2FA 挑战。
  Future<V2LoginResult> login({
    required String account,
    required String password,
    bool rememberMe = false,
  }) {
    return _loginRequest(ApiPaths.authTokens, {
      'account': account,
      'password': password,
      'remember_me': rememberMe,
    }, parseLoginResult);
  }

  /// 获取当前登录用户注册新 Passkey 所需的 WebAuthn 挑战参数（需要携带鉴权令牌）。
  Future<PasskeyChallenge> beginPasskeyRegistration() =>
      _beginPasskey(ApiPaths.authPasskeyRegistrationOptions, sendAuth: true);

  /// 获取匿名用户使用 Passkey 登录所需的 WebAuthn 认证挑战参数。
  Future<PasskeyChallenge> beginPasskeyAuthentication() =>
      _beginPasskey(ApiPaths.authPasskeyAuthenticationOptions, sendAuth: false);

  /// 发起 Passkey 挑战选项请求的内部公共入口。
  Future<PasskeyChallenge> _beginPasskey(
    String path, {
    required bool sendAuth,
  }) => _client.requestData(
    path,
    method: 'POST',
    sendAuth: sendAuth,
    decode: (data) => PasskeyChallenge.fromJson(toMap(data)),
  );

  /// 将系统认证器生成的 Passkey 注册凭证提交服务端校验并保存，返回已落库的凭证元信息。
  Future<PasskeyCredential> verifyPasskeyRegistration({
    required String challengeId,
    required Map<String, dynamic> credential,
    required String label,
  }) => _client.requestData(
    ApiPaths.authPasskeyRegistrationVerification,
    method: 'POST',
    data: {
      'challenge_id': challengeId,
      'credential': credential,
      if (label.isNotEmpty) 'label': label,
    },
    decode: (data) =>
        PasskeyCredential.fromJson(toMap(toMap(data)['credential'])),
  );

  /// 提交 Passkey 断言凭证完成登录校验，与密码登录共用可信设备 Cookie 透传逻辑。
  Future<V2LoginResult> verifyPasskeyAuthentication({
    required String challengeId,
    required Map<String, dynamic> credential,
    required bool rememberMe,
  }) => _loginRequest(ApiPaths.authPasskeyAuthenticationVerification, {
    'challenge_id': challengeId,
    'credential': credential,
    'remember_me': rememberMe,
  }, parseLoginResult);

  /// 查询当前账号下已绑定的全部 Passkey 凭证列表。
  Future<List<PasskeyCredential>> listPasskeys() => _client.requestData(
    ApiPaths.usersMePasskeys,
    decode: (data) {
      final credentials = toMap(data)['credentials'];
      if (credentials is! List) {
        throw const FormatException('Invalid Passkey list');
      }
      return credentials
          .map((item) => PasskeyCredential.fromJson(toMap(item)))
          .toList(growable: false);
    },
  );

  /// 按凭证 ID 解绑指定 Passkey，对路径段做 URI 编码以兼容 Base64URL 字符。
  Future<void> removePasskey(String id) => _client.requestData<void>(
    '${ApiPaths.usersMePasskeys}/${Uri.encodeComponent(id)}',
    method: 'DELETE',
    decode: (_) {},
  );

  /// 发送可触发登录态建立的匿名请求（密码登录、Passkey 登录、GitHub 登录轮询）。
  /// 在非 Web 端手动读取当前 API 源对应的可信设备 Cookie 以跳过重复 2FA，并在异步读取前后校验 `tokenStore.revision` 防止并发登录抢占。
  Future<T> _loginRequest<T>(
    String path,
    Map<String, Object> data,
    T Function(Map<String, dynamic>) decode, {
    CancelToken? cancelToken,
  }) async {
    // 记录发起前的会话版本号，防止读取本地存储期间发生登出或切号导致请求上下文失效
    final revision = _client.tokenStore.revision;
    // Web 端依赖浏览器自动携带 HttpOnly Cookie，仅原生端从安全存储中读取可信设备凭证
    final proof = kIsWeb
        ? null
        : await _client.tokenStore.readTrustedDevice(_client.config.apiBaseUrl);
    if (_client.tokenStore.revision != revision) {
      throw StateError('Authentication operation superseded');
    }
    return _client.requestData<T>(
      path,
      method: 'POST',
      data: data,
      sendAuth: false,
      headers: proof == null
          ? null
          : {'Cookie': '${ApiClient.trustedDeviceCookie}=$proof'},
      cancelToken: cancelToken,
      decode: (data) => decode(toMap(data)),
    );
  }

  /// 创建 GitHub OAuth 轮询授权流程；`signIn` 为 true 时走匿名登录端点，为 false 时走已登录用户的账号绑定端点。
  Future<GitHubOAuthFlow> beginGitHubOAuth({
    required bool signIn,
    required CancelToken cancelToken,
  }) => _client.requestData(
    signIn ? ApiPaths.authGitHubLoginFlows : ApiPaths.usersMeGitHubFlows,
    method: 'POST',
    sendAuth: !signIn,
    cancelToken: cancelToken,
    decode: (data) => GitHubOAuthFlow.fromJson(toMap(data)),
  );

  /// 轮询 GitHub 登录授权流程状态；未完成时返回 null，完成后返回登录结果或 2FA 挑战。
  Future<V2LoginResult?> pollGitHubLogin(
    GitHubOAuthFlow flow, {
    required bool rememberMe,
    required CancelToken cancelToken,
  }) => _loginRequest(
    '${ApiPaths.authGitHubLoginFlows}/${flow.id}/complete',
    {'flow_key': flow.key, 'remember_me': rememberMe},
    (data) => _gitHubCompletion(data, 'login', parseLoginResult),
    cancelToken: cancelToken,
  );

  /// 轮询已登录用户的 GitHub 账号绑定流程状态；未完成时返回 null，完成后返回绑定详情。
  Future<GitHubLink?> pollGitHubLink(
    GitHubOAuthFlow flow, {
    required CancelToken cancelToken,
  }) => _client.requestData(
    '${ApiPaths.usersMeGitHubFlows}/${flow.id}/complete',
    method: 'POST',
    data: {'flow_key': flow.key},
    cancelToken: cancelToken,
    decode: (data) =>
        _gitHubCompletion(toMap(data), 'link', GitHubLink.fromJson),
  );

  /// 解析 GitHub OAuth 轮询响应的统一状态机：`pending` 返回 null，`completed` 按指定字段解码，其余形态视为契约异常。
  T? _gitHubCompletion<T>(
    Map<String, dynamic> data,
    String key,
    T Function(Map<String, dynamic>) decode,
  ) {
    if (data['status'] == 'pending') return null;
    if (data['status'] != 'completed' || data[key] is! Map) {
      throw const FormatException('Invalid GitHub OAuth completion');
    }
    return decode(toMap(data[key]));
  }

  /// 读取当前用户的 GitHub 绑定状态；后端显式返回 `link: null` 表示未绑定，缺失键则抛格式错误。
  Future<GitHubLink?> readGitHubLink() => _client.requestData(
    ApiPaths.usersMeGitHub,
    decode: (data) {
      final receipt = toMap(data);
      if (!receipt.containsKey('link')) {
        throw const FormatException('Invalid GitHub link receipt');
      }
      final link = receipt['link'];
      return link == null ? null : GitHubLink.fromJson(toMap(link));
    },
  );

  /// 解除当前账号与 GitHub 的绑定关系。
  Future<void> removeGitHubLink() => _client.requestData<void>(
    ApiPaths.usersMeGitHub,
    method: 'DELETE',
    decode: (_) {},
  );

  /// 提交双因素验证码完成登录，同时通过响应回调捕获服务端下发的可信设备凭证供后续免 2FA 登录使用。
  Future<V2LoginSuccess> completeTwoFactor({
    required String challengeId,
    required String code,
  }) async {
    // 捕获响应头/Set-Cookie 中提取出的可信设备凭证，待上层按会话版本原子持久化
    String? proof;
    final response = await _client.request<V2LoginSuccess>(
      '${ApiPaths.authTwoFactorChallenges}/$challengeId',
      method: 'POST',
      data: {'code': code},
      sendAuth: false,
      onTrustedDeviceProof: (value) => proof = value,
      decode: (data) {
        return parseLoginSuccess(toMap(data));
      },
    );
    return V2LoginSuccess(
      user: response.data.user,
      tokens: response.data.tokens,
      trustedDeviceProof: proof,
    );
  }

  /// 按会话版本号将可信设备凭证绑定到当前 API Base URL 写入本地安全存储。
  Future<void> rememberTrustedDevice(String proof, int revision) => _client
      .tokenStore
      .rememberTrustedDevice(_client.config.apiBaseUrl, proof, revision);

  /// 使用刷新令牌换取新的访问令牌与刷新令牌对。
  Future<V2TokenData> refresh({required String refreshToken}) {
    return _client.requestData<V2TokenData>(
      ApiPaths.authTokensCurrent,
      method: 'PATCH',
      data: {'refresh_token': refreshToken},
      sendAuth: false,
      decode: (data) => V2TokenData.fromSessionJson(toMap(data)),
    );
  }

  /// 通知服务端吊销当前会话令牌。
  Future<void> logout() async {
    await _client.request<void>(
      ApiPaths.authTokensCurrent,
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 分页获取当前账号的活跃设备会话列表（每页固定 20 条）。
  Future<PagedResult<V2SessionItem>> listSessions({int page = 1}) {
    return _client.requestPaged<V2SessionItem>(
      ApiPaths.authSessions,
      query: {'page': page, 'page_size': 20},
      decodeItem: (data) => V2SessionItem.fromJson(toMap(data)),
    );
  }

  /// 吊销指定 `sessionId` 对应的单个会话。
  Future<void> revokeSession(String sessionId) async {
    await _client.request<void>(
      '${ApiPaths.authSessions}/$sessionId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 一次性吊销除当前设备外的其余所有活跃会话。
  Future<void> revokeOtherSessions() async {
    await _client.request<void>(
      ApiPaths.authSessionsOthers,
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 提交邮箱验证码与新密码重置账号密码，重置后服务端会使旧会话失效。
  Future<void> requestPasswordReset({
    required String email,
    required String verificationId,
    required String code,
    required String newPassword,
  }) async {
    await _client.request<void>(
      ApiPaths.authPasswordReset,
      method: 'POST',
      data: {
        'email': email,
        'verification_id': verificationId,
        'code': code,
        'new_password': newPassword,
      },
      sendAuth: false,
      decode: (_) {},
    );
  }
}
