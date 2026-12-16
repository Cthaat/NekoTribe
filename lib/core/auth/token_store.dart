// 安全会话令牌、受信任设备凭证及设备指纹的持久化存储层。
// 内部通过串行 Future 队列、版本号乐观并发控制与 `sessionId` 提交标记，
// 协同 `ApiClient` 与认证状态控制器避免并发刷新、登出和端点切换导致的凭据覆盖或半写读取。

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import '../constants/storage_keys.dart';
import 'session_storage_support.dart'
    if (dart.library.js_interop) 'session_storage_support_web.dart';
import 'token_pair.dart';
export 'token_pair.dart';

/// 受信任设备凭证的格式规范：`td1_` 前缀加 64 位小写十六进制字符（总长 68）。
final _trustedDevicePattern = RegExp(r'^td1_[0-9a-f]{64}$');

/// 校验字符串是否为合法的受信任设备凭证，避免写入或上报损坏的 Cookie 值。
bool isTrustedDeviceProof(String proof) =>
    proof.length == 68 && _trustedDevicePattern.hasMatch(proof);

/// 当前平台无法安全持久化会话数据时抛出的异常（例如 Web 非 HTTPS 上下文）。
class SessionStorageUnavailable implements Exception {
  const SessionStorageUnavailable();
}

/// 内部会话变更事件分发器，避免直接将 `ChangeNotifier` 的全部接口暴露给外部调用方。
class _SessionChangeSignal extends ChangeNotifier {
  void publish() => notifyListeners();
}

/// 负责会话令牌对、受信任设备凭证与设备指纹读写的核心存储类。
///
/// 关键不变量：
/// 1. 所有对底层安全存储和内存缓存 `_cached` 的访问均通过 `_exclusive` 串行化；
/// 2. 每次会话状态变更递增 `revision`，端点切换递增 `endpointRevision`，供 `ApiClient` 识别陈旧请求；
/// 3. `StorageKeys.sessionId` 作为两阶段写入的最终提交标记，确保异常中断不会留下可被误读的半写会话。
class TokenStore {
  TokenStore({FlutterSecureStorage? storage})
    : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;
  TokenPair? _cached;
  String? _deviceFingerprintCache;
  Future<void> _operations = Future<void>.value();
  int _revision = 0;
  int _endpointRevision = 0;
  int _pendingSessionChanges = 0;
  final _sessionChanges = _SessionChangeSignal();

  /// 当前会话版本号；登录、登出或会话重置时自增，用于拦截过期刷新回写与过期登出清理。
  int get revision => _revision;

  /// 当前后端端点版本号；切换端点时自增，令旧 `ApiClient` 立即停止后续请求和回调。
  int get endpointRevision => _endpointRevision;

  /// 当前运行环境是否具备持久化安全存储能力。
  bool get supportsSessionStorage => sessionStorageSupported;

  /// 断言当前环境支持安全存储，不支持时抛出 `SessionStorageUnavailable`。
  void requireSessionStorage() {
    if (!supportsSessionStorage) throw const SessionStorageUnavailable();
  }

  /// 是否存在正在执行中的会话切换事务（如登录、登出或端点切换）。
  bool get isSessionChanging => _pendingSessionChanges > 0;

  /// 注册会话变更监听器，返回用于取消监听的清理回调。
  VoidCallback listenSessionChanges(VoidCallback listener) {
    _sessionChanges.addListener(listener);
    return () => _sessionChanges.removeListener(listener);
  }

  /// 立即推进会话版本号并广播变更，使在途的旧会话请求失效。
  int beginSessionChange() {
    final revision = ++_revision;
    _sessionChanges.publish();
    return revision;
  }

  /// 在会话变更事务上下文中执行 `action`，自动维护 `_pendingSessionChanges` 计数与通知广播。
  Future<T> runSessionChange<T>(Future<T> Function(int revision) action) async {
    _pendingSessionChanges++;
    final revision = beginSessionChange();
    try {
      return await action(revision);
    } finally {
      _pendingSessionChanges--;
      _sessionChanges.publish();
    }
  }

  /// 将存储读写操作排入串行队列执行，消除内存缓存与异步安全存储之间的并发竞态。
  Future<T> _exclusive<T>(Future<T> Function() operation) {
    final result = _operations.then((_) => operation());
    // 队列尾节点吞掉异常，确保单次读写失败不会卡死后续排队的所有操作。
    _operations = result.then<void>(
      (_) {},
      onError: (Object error, StackTrace stack) {},
    );
    return result;
  }

  /// 串行读取当前持久化的会话令牌对；未登录或环境不支持安全存储时返回 `null`。
  Future<TokenPair?> read() => _exclusive(_readPair);

  /// 按编码后的后端端点隔离受信任设备凭证键名，避免多环境端点串用凭证。
  String _trustedDeviceKey(String endpoint) =>
      'nekotribe.trusted_device.${Uri.encodeComponent(endpoint)}';

  /// 读取指定后端端点对应的受信任设备凭证；格式不合法或读取异常时返回 `null`。
  Future<String?> readTrustedDevice(String endpoint) => _exclusive(() async {
    if (!supportsSessionStorage) return null;
    try {
      final proof = await _storage.read(key: _trustedDeviceKey(endpoint));
      return proof != null && isTrustedDeviceProof(proof) ? proof : null;
    } on Exception {
      return null;
    }
  });

  /// 在会话版本仍匹配 `expectedRevision` 时持久化受信任设备凭证。
  ///
  /// 若写入期间会话发生切换，则立即回滚删除，避免将旧账号的设备凭证遗留给新会话。
  Future<void> rememberTrustedDevice(
    String endpoint,
    String proof,
    int expectedRevision,
  ) => _exclusive(() async {
    if (_revision != expectedRevision ||
        !supportsSessionStorage ||
        !isTrustedDeviceProof(proof)) {
      return;
    }
    final key = _trustedDeviceKey(endpoint);
    try {
      await _storage.write(key: key, value: proof);
      if (_revision != expectedRevision) await _storage.delete(key: key);
    } on Exception {
      // The current login remains valid when the optional device write fails.
    }
  });

  /// 优先返回内存缓存；缓存未命中时从安全存储恢复完整令牌对并校验必填三元组。
  Future<TokenPair?> _readPair() async {
    if (!supportsSessionStorage) return null;
    if (_cached != null) return _cached;
    final access = await _storage.read(key: StorageKeys.accessToken);
    final refresh = await _storage.read(key: StorageKeys.refreshToken);
    final session = await _storage.read(key: StorageKeys.sessionId);
    // 任一核心字段缺失均视为未提交或已清理的无效会话，防止读取半写状态。
    if (access == null ||
        access.isEmpty ||
        refresh == null ||
        refresh.isEmpty ||
        session == null ||
        session.isEmpty) {
      return null;
    }
    final accessExp = await _storage.read(
      key: StorageKeys.accessTokenExpiresAt,
    );
    final refreshExp = await _storage.read(
      key: StorageKeys.refreshTokenExpiresAt,
    );
    _cached = TokenPair(
      accessToken: access,
      refreshToken: refresh,
      sessionId: session,
      accessTokenExpiresAt: accessExp == null
          ? null
          : DateTime.tryParse(accessExp),
      refreshTokenExpiresAt: refreshExp == null
          ? null
          : DateTime.tryParse(refreshExp),
    );
    return _cached;
  }

  /// 串行写入新的会话令牌对（不校验版本号，适用于显式覆盖场景）。
  Future<void> write(TokenPair pair) => _exclusive(() => _writePair(pair));

  /// 仅当当前会话版本仍等于 `expectedRevision` 时写入令牌对，返回是否提交成功。
  ///
  /// 写入前后双重校验版本号；若异步写入期间版本号变化，则撤销 `sessionId` 提交标记并清空缓存。
  Future<bool> writeIfCurrent(TokenPair pair, int expectedRevision) =>
      _exclusive(() async {
        if (_revision != expectedRevision) return false;
        await _writePair(pair);
        if (_revision != expectedRevision) {
          _cached = null;
          await _storage.delete(key: StorageKeys.sessionId);
          return false;
        }
        return true;
      });

  /// 以两阶段顺序原子化写入令牌对：先删旧 `sessionId`、再写主体字段、最后写回新 `sessionId`。
  Future<void> _writePair(TokenPair pair) async {
    requireSessionStorage();
    if (pair.sessionId.trim().isEmpty ||
        pair.accessToken.trim().isEmpty ||
        pair.refreshToken.trim().isEmpty) {
      throw const FormatException('Invalid token pair');
    }
    // sessionId is the durable commit marker; readers cannot use partial writes.
    // 先清缓存并移除旧提交标记，保证写入过程中崩溃不会暴露新旧混杂的令牌组合。
    _cached = null;
    await _storage.delete(key: StorageKeys.sessionId);
    await _storage.write(key: StorageKeys.accessToken, value: pair.accessToken);
    await _storage.write(
      key: StorageKeys.refreshToken,
      value: pair.refreshToken,
    );
    if (pair.accessTokenExpiresAt != null) {
      await _storage.write(
        key: StorageKeys.accessTokenExpiresAt,
        value: pair.accessTokenExpiresAt!.toIso8601String(),
      );
    } else {
      await _storage.delete(key: StorageKeys.accessTokenExpiresAt);
    }
    if (pair.refreshTokenExpiresAt != null) {
      await _storage.write(
        key: StorageKeys.refreshTokenExpiresAt,
        value: pair.refreshTokenExpiresAt!.toIso8601String(),
      );
    } else {
      await _storage.delete(key: StorageKeys.refreshTokenExpiresAt);
    }
    // 所有字段落盘后再写入 sessionId 完成提交并刷新内存缓存。
    await _storage.write(key: StorageKeys.sessionId, value: pair.sessionId);
    _cached = pair;
  }

  /// 基于当前已有会话原地更新访问令牌（及可选的轮换刷新令牌与过期时间）。
  ///
  /// 若当前不存在已持久化的会话，则直接忽略，避免在登出后重新复活会话。
  Future<void> updateAccess({
    required String accessToken,
    DateTime? accessTokenExpiresAt,
    String? refreshToken,
    DateTime? refreshTokenExpiresAt,
  }) => _exclusive(() async {
    final current = await _readPair();
    if (current == null) return;
    final next = TokenPair(
      accessToken: accessToken,
      refreshToken: refreshToken ?? current.refreshToken,
      sessionId: current.sessionId,
      accessTokenExpiresAt:
          accessTokenExpiresAt ?? current.accessTokenExpiresAt,
      refreshTokenExpiresAt:
          refreshTokenExpiresAt ?? current.refreshTokenExpiresAt,
    );
    await _writePair(next);
  });

  /// 发起一次会话变更事务并清空本地持久化的全部会话凭据与用户信息。
  Future<void> clear() => runSessionChange((_) => _exclusive(_clearPair));

  // Let already queued credential writes finish before invalidating old clients.
  /// 切换后端端点：排入串行队列等待在途凭据写入收尾后，递增 `endpointRevision` 并通知上层重建网络层。
  Future<void> switchEndpoint(void Function() publish) => _exclusive(() async {
    _endpointRevision++;
    await runSessionChange((_) async => publish());
  });

  /// 检查内存缓存或底层安全存储中是否存在任意会话残留键值。
  Future<bool> _hasStoredSession() async {
    if (_cached != null) return true;
    if (!supportsSessionStorage) return false;
    for (final key in const [
      StorageKeys.sessionId,
      StorageKeys.accessToken,
      StorageKeys.refreshToken,
      StorageKeys.currentUser,
    ]) {
      final value = await _storage.read(key: key);
      if (value != null && value.isNotEmpty) return true;
    }
    return false;
  }

  /// 仅当版本号仍为 `expectedRevision` 且确实存在已存会话时执行清理，返回是否实际触发了登出清理。
  ///
  /// 供 `ApiClient` 在 401 刷新失败时调用，避免重复触发登出回调或误删刚刚重新登录的新会话。
  Future<bool> clearIfCurrent(int expectedRevision) => _exclusive(() async {
    if (_revision != expectedRevision) return false;
    if (!await _hasStoredSession()) return false;
    if (_revision != expectedRevision) return false;
    return runSessionChange((_) async {
      await _clearPair();
      return true;
    });
  });

  /// 清除内存缓存及安全存储中的全部令牌、过期时间与缓存用户信息。
  Future<void> _clearPair() async {
    _cached = null;
    if (!supportsSessionStorage) return;
    await _storage.delete(key: StorageKeys.sessionId);
    await _storage.delete(key: StorageKeys.accessToken);
    await _storage.delete(key: StorageKeys.refreshToken);
    await _storage.delete(key: StorageKeys.accessTokenExpiresAt);
    await _storage.delete(key: StorageKeys.refreshTokenExpiresAt);
    await _storage.delete(key: StorageKeys.currentUser);
  }

  /// 获取或懒生成并持久化当前设备的稳定指纹（`fp_<uuid-v4>`），用于请求头审计与会话设备识别。
  Future<String> deviceFingerprint() async {
    requireSessionStorage();
    if (_deviceFingerprintCache != null) return _deviceFingerprintCache!;
    var fp = await _storage.read(key: StorageKeys.deviceFingerprint);
    if (fp == null || fp.isEmpty) {
      fp = 'fp_${const Uuid().v4()}';
      await _storage.write(key: StorageKeys.deviceFingerprint, value: fp);
    }
    _deviceFingerprintCache = fp;
    return fp;
  }
}
