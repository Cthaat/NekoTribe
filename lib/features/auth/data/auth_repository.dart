// 认证领域仓库层，负责协调 `AuthApi` 网络请求与 `TokenStore` 本地会话状态的一致性。
// 所有登录、2FA 完成、登出与凭证变更引发的会话清理均通过 `TokenStore.runSessionChange` 和单调递增的
// `sessionRevision` 进行并发防抢占校验，确保过期的异步结果不会覆盖更新的会话态，并触发全局清理回调。

import 'package:dio/dio.dart' show CancelToken;
import 'package:flutter/foundation.dart';

import '../../../core/auth/token_store.dart';
import '../../users/domain/user_models.dart';
import '../domain/auth_models.dart';
import '../domain/github_oauth_models.dart';
import '../domain/passkey_models.dart';
import 'auth_api.dart';

/// 会话成功清理后颁发的版本回执，用于调用方确认随后状态重置仍对应本次清理事件。
class SessionClearReceipt {
  /// 使用清理完成后最新的会话版本号创建回执。
  const SessionClearReceipt(this.revision);

  /// 清理完成后的 `TokenStore` 版本号。
  final int revision;
}

/// 本地会话被清理后触发的异步回调（通常用于重置应用级缓存与用户信息状态）。
typedef SessionClearedCallback = Future<void> Function(int revision);

/// 认证仓库，统一编排 OTP、注册、多种登录方式、Passkey/GitHub 绑定及会话生命周期变更。
class AuthRepository {
  /// 注入底层认证接口、令牌存储和可选的会话清理后置钩子。
  AuthRepository({
    required AuthApi api,
    required TokenStore tokenStore,
    SessionClearedCallback? onSessionCleared,
  }) : _api = api,
       _tokenStore = tokenStore,
       _onSessionCleared = onSessionCleared;

  final AuthApi _api;
  final TokenStore _tokenStore;
  final SessionClearedCallback? _onSessionCleared;

  /// 当前令牌存储的单调递增会话版本号，用于并发竞态判定。
  int get sessionRevision => _tokenStore.revision;

  /// 是否正处于会话切换/登录/登出互斥锁区间内。
  bool get isSessionChanging => _tokenStore.isSessionChanging;

  /// 订阅会话变更状态通知，返回取消监听的清理函数。
  VoidCallback listenSessionChanges(VoidCallback listener) =>
      _tokenStore.listenSessionChanges(listener);

  /// 校验给定的清理回执是否仍与当前最新会话版本一致（未发生更新的登录或登出）。
  bool isCurrentReceipt(SessionClearReceipt receipt) =>
      sessionRevision == receipt.revision;

  /// 请求发送 OTP，先校验当前环境具备可用的会话存储能力。
  Future<V2AuthOtpData> requestOtp({
    required String account,
    required String purpose,
  }) async {
    _tokenStore.requireSessionStorage();
    return _api.requestOtp(account: account, purpose: purpose);
  }

  /// 校验用户输入的 OTP 验证码。
  Future<V2AuthOtpVerificationData> verifyOtp({
    required String account,
    required String purpose,
    required String verificationId,
    required String code,
  }) async {
    _tokenStore.requireSessionStorage();
    return _api.verifyOtp(
      account: account,
      purpose: purpose,
      verificationId: verificationId,
      code: code,
    );
  }

  /// 完成新账号注册（仅创建账号，不自动建立登录会话）。
  Future<V2SelfUser> register({
    required String email,
    required String username,
    required String displayName,
    required String password,
    required String confirmPassword,
    required String verificationId,
    required bool agreeToTerms,
  }) async {
    _tokenStore.requireSessionStorage();
    return _api.register(
      email: email,
      username: username,
      displayName: displayName,
      password: password,
      confirmPassword: confirmPassword,
      verificationId: verificationId,
      agreeToTerms: agreeToTerms,
    );
  }

  /// 账号密码登录；若成功返回令牌则在会话互斥锁内原子落盘。
  Future<V2LoginResult> login({
    required String account,
    required String password,
    bool rememberMe = false,
  }) => _runLogin(
    (_) => _api.login(
      account: account,
      password: password,
      rememberMe: rememberMe,
    ),
  );

  /// Passkey 登录编排：依次向后端拉取挑战、拉起系统认证器签名、提交后端校验。
  /// 每一步异步边界都通过 `_requireActive` 校验会话版本与调用页面存活状态，防止页面退出或并发切号后继续写入令牌。
  Future<V2LoginResult> loginWithPasskey({
    required PasskeyPrompt authenticate,
    required bool Function() isActive,
    bool rememberMe = false,
  }) => _runLogin((revision) async {
    final challenge = await _api.beginPasskeyAuthentication();
    _requireActive(revision, isActive);
    final credential = await authenticate(challenge.options);
    _requireActive(revision, isActive);
    final result = await _api.verifyPasskeyAuthentication(
      challengeId: challenge.id,
      credential: credential,
      rememberMe: rememberMe,
    );
    _requireActive(revision, isActive);
    return result;
  });

  /// 所有登录入口的统一执行壳：确保本地存储可用并在 `runSessionChange` 互斥域内落盘令牌。
  Future<V2LoginResult> _runLogin(
    Future<V2LoginResult> Function(int revision) request,
  ) async {
    _tokenStore.requireSessionStorage();
    return _tokenStore.runSessionChange((revision) async {
      final result = await request(revision);
      // 仅在直接登录成功时写入令牌；若触发 2FA 挑战则延迟至二步验证完成后再落盘
      if (result is V2LoginSuccess) {
        await _persistTokens(result.tokens, revision);
      }
      _requireCurrent(revision);
      return result;
    });
  }

  /// 为当前已登录账号注册新的 Passkey，跨步校验会话版本与页面存活以防中途登出或关闭界面。
  Future<PasskeyCredential> registerPasskey({
    required PasskeyPrompt create,
    required String label,
    required bool Function() isActive,
  }) async {
    final revision = sessionRevision;
    _requireActive(revision, isActive);
    final challenge = await _api.beginPasskeyRegistration();
    _requireActive(revision, isActive);
    final credential = await create(challenge.options);
    _requireActive(revision, isActive);
    final result = await _api.verifyPasskeyRegistration(
      challengeId: challenge.id,
      credential: credential,
      label: label,
    );
    _requireActive(revision, isActive);
    return result;
  }

  /// 获取当前账号已注册的 Passkey 列表。
  Future<List<PasskeyCredential>> listPasskeys() => _api.listPasskeys();

  /// 删除指定 ID 的 Passkey。
  Future<void> removePasskey(String id) => _api.removePasskey(id);

  /// 启动 GitHub OAuth 授权流程；登录模式下预先检查本地令牌存储是否可用。
  Future<GitHubOAuthFlow> beginGitHubOAuth({
    required bool signIn,
    required CancelToken cancelToken,
  }) {
    if (signIn) _tokenStore.requireSessionStorage();
    return _api.beginGitHubOAuth(signIn: signIn, cancelToken: cancelToken);
  }

  /// 轮询 GitHub 登录授权完成状态。
  Future<V2LoginResult?> pollGitHubLogin(
    GitHubOAuthFlow flow, {
    required bool rememberMe,
    required CancelToken cancelToken,
  }) => _api.pollGitHubLogin(
    flow,
    rememberMe: rememberMe,
    cancelToken: cancelToken,
  );

  /// 将轮询拿到的 GitHub 登录结果提交落盘，提交前校验自启动流程以来会话版本未被其他操作抢占。
  Future<V2LoginResult> finishGitHubLogin(
    V2LoginResult result,
    int expectedRevision,
  ) {
    _requireCurrent(expectedRevision);
    return _runLogin((_) async => result);
  }

  /// 轮询已登录账号的 GitHub 绑定状态。
  Future<GitHubLink?> pollGitHubLink(
    GitHubOAuthFlow flow, {
    required CancelToken cancelToken,
  }) => _api.pollGitHubLink(flow, cancelToken: cancelToken);

  /// 查询当前账号的 GitHub 绑定信息。
  Future<GitHubLink?> readGitHubLink() => _api.readGitHubLink();

  /// 解除当前账号的 GitHub 绑定。
  Future<void> removeGitHubLink() => _api.removeGitHubLink();

  /// 提交 2FA 验证码完成登录：在会话锁内依次持久化令牌对与可选的可信设备凭证。
  Future<V2LoginSuccess> completeTwoFactor({
    required String challengeId,
    required String code,
  }) async {
    _tokenStore.requireSessionStorage();
    return _tokenStore.runSessionChange((revision) async {
      final result = await _api.completeTwoFactor(
        challengeId: challengeId,
        code: code,
      );
      await _persistTokens(result.tokens, revision);
      final proof = result.trustedDeviceProof;
      if (proof != null) await _api.rememberTrustedDevice(proof, revision);
      _requireCurrent(revision);
      return result;
    });
  }

  /// 执行密码重置并在成功后强制清理本地旧会话，返回清理回执以便 UI 同步退出登录态。
  Future<SessionClearReceipt> requestPasswordReset({
    required String email,
    required String verificationId,
    required String code,
    required String newPassword,
  }) async {
    _tokenStore.requireSessionStorage();
    final revision = sessionRevision;
    await _api.requestPasswordReset(
      email: email,
      verificationId: verificationId,
      code: code,
      newPassword: newPassword,
    );
    _requireCurrent(revision);
    // 服务端重置密码会令旧会话失效，本地必须立即清理令牌并通知上游清理用户缓存
    final receipt = await _clearCurrentSession(revision);
    if (receipt == null) {
      throw StateError('Authentication operation superseded');
    }
    return receipt;
  }

  /// 退出当前登录会话：优先尝试吊销服务端令牌，无论网络结果如何均执行本地会话清理。
  Future<SessionClearReceipt?> logout() =>
      _tokenStore.runSessionChange((revision) async {
        try {
          await _api.logout();
        } catch (_) {
          // 即使后端登出失败也清理本地令牌
        }
        return _clearCurrentSession(revision);
      });

  /// 在修改密码等凭证变更后，按预期版本条件清理当前本地会话。
  Future<SessionClearReceipt?> clearAfterCredentialMutation(
    int expectedRevision,
  ) => _clearCurrentSession(expectedRevision);

  /// 基于期望版本号执行 CAS 式的本地令牌清理，并在版本号推进为 `revision + 1` 时触发 `_onSessionCleared` 钩子。
  Future<SessionClearReceipt?> _clearCurrentSession(int revision) async {
    final clearedRevision = revision + 1;
    try {
      // 若期间已有并发操作推进了版本号，则放弃清理返回 null，避免误删新会话
      if (!await _tokenStore.clearIfCurrent(revision)) return null;
    } catch (_) {
      // 即使底层持久化清理抛出异常，只要内存版本已推进到 clearedRevision 仍需通知上游重置状态
      if (sessionRevision == clearedRevision) {
        await _onSessionCleared?.call(clearedRevision);
      }
      rethrow;
    }
    if (sessionRevision != clearedRevision) return null;
    await _onSessionCleared?.call(clearedRevision);
    // 二次校验：回调异步执行期间可能已发起新登录，仅版本未变时签发回执
    if (sessionRevision != clearedRevision) return null;
    return SessionClearReceipt(clearedRevision);
  }

  /// 检查本地安全存储中是否存在有效令牌对。
  Future<bool> hasSession() async {
    final pair = await _tokenStore.read();
    return pair != null;
  }

  /// 校验当前会话版本未被并发操作抢占，否则抛出 `StateError` 中断过期的认证流程。
  void _requireCurrent(int revision) {
    if (_tokenStore.revision != revision) {
      throw StateError('Authentication operation superseded');
    }
  }

  /// 同时校验会话版本未漂移且调用方上下文（如 Widget mounted/任务未取消）仍然存活。
  void _requireActive(int revision, bool Function() isActive) {
    _requireCurrent(revision);
    if (!isActive()) throw StateError('Authentication operation superseded');
  }

  /// 校验令牌完整性并按版本条件原子写入 `TokenStore`，若写入时已被并发操作取代则抛出异常。
  Future<void> _persistTokens(V2TokenData tokens, int revision) async {
    tokens.validateSession();
    final accessToken = tokens.accessToken ?? '';
    final refreshToken = tokens.refreshToken ?? '';
    final accessExp = tokens.accessTokenExpiresAt;
    final refreshExp = tokens.refreshTokenExpiresAt;
    final stored = await _tokenStore.writeIfCurrent(
      TokenPair(
        accessToken: accessToken,
        refreshToken: refreshToken,
        sessionId: tokens.sessionId,
        accessTokenExpiresAt: accessExp == null
            ? null
            : DateTime.tryParse(accessExp),
        refreshTokenExpiresAt: refreshExp == null
            ? null
            : DateTime.tryParse(refreshExp),
      ),
      revision,
    );
    if (!stored) throw StateError('Authentication operation superseded');
  }
}
