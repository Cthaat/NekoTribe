// 本地帖子文本草稿存储与会话隔离模块：基于 `SharedPreferences` 为发帖编辑器提供
// 离线防丢草稿读写。核心机制包括：串行异步队列避免并发写乱序、按“后端地址+用户 ID+发布作用域”
// 隔离存储键，以及绑定 `TokenStore` 会话修订号防止账号切换或登出后串写他人草稿。

import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../../core/auth/token_store.dart';
import '../../../core/constants/storage_keys.dart';
import '../../realtime/data/realtime_service.dart'
    show realtimeUserIdFromAccessToken;

/// 本地持久化草稿值类型：记录正文文本及当前是否处于 Markdown 模式。
typedef LocalPostDraftText = ({String text, bool markdown});

/// 全局单例 `LocalPostDraftStore` Provider，统一串行化本地草稿 I/O。
final localPostDraftStoreProvider = Provider<LocalPostDraftStore>(
  (_) => LocalPostDraftStore(),
);

/// 底层本地草稿持久化仓库，使用尾链队列保证同一进程内的读写删按调用顺序串行执行。
class LocalPostDraftStore {
  Future<void> _pending = Future.value();

  /// 将对 `SharedPreferences` 的操作追加到内部串行队列，避免快速输入时旧写覆盖新写。
  Future<T> _access<T>(
    FutureOr<T> Function(SharedPreferences prefs) operation,
  ) {
    final next = _pending.then((_) async {
      return await operation(await SharedPreferences.getInstance());
    });
    // 吞掉前序任务异常以防止队列链断裂，原始错误仍通过返回给调用方的 `next` 抛出。
    _pending = next.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return next;
  }

  /// 反序列化 JSON 字符串为草稿记录；遇到损坏数据或类型不符时静默返回 `null`。
  LocalPostDraftText? _decode(String? raw) {
    if (raw == null) return null;
    try {
      final value = jsonDecode(raw);
      if (value is Map<String, Object?> &&
          value['text'] is String &&
          value['markdown'] is bool) {
        return (
          text: value['text'] as String,
          markdown: value['markdown'] as bool,
        );
      }
    } on FormatException {
      return null;
    }
    return null;
  }

  /// 读取指定键的本地草稿，不存在或格式非法时返回 `null`。
  Future<LocalPostDraftText?> read(String key) =>
      _access((prefs) => _decode(prefs.getString(key)));

  /// 持久化本地草稿；若既非 Markdown 模式且正文为空，则直接移除该键以清理存储。
  Future<bool> save(String key, LocalPostDraftText draft) => _access((prefs) {
    if (!draft.markdown && draft.text.isEmpty) return prefs.remove(key);
    return prefs.setString(
      key,
      jsonEncode({'text': draft.text, 'markdown': draft.markdown}),
    );
  });

  /// 删除指定键的本地草稿；传入 `expected` 时仅当当前存储内容与其完全一致才删除，
  /// 防止发布成功后误删用户在等待期间新输入的内容。
  Future<bool> clear(String key, {LocalPostDraftText? expected}) =>
      _access((prefs) {
        if (expected != null && _decode(prefs.getString(key)) != expected) {
          return true;
        }
        return prefs.remove(key);
      });
}

/// 绑定单次编辑页面生命周期的本地草稿会话。
///
/// 构造时快照当前 `TokenStore` 的登录会话版本与后端端点版本，
/// 一旦用户切换账号、切换环境或页面销毁（`invalidate`），所有迟到的异步恢复与保存都会被丢弃。
class LocalPostDraftSession {
  LocalPostDraftSession({
    required LocalPostDraftStore storage,
    required TokenStore tokens,
    required String backend,
    int? groupId,
  }) : _storage = storage,
       _tokens = tokens,
       _revision = tokens.revision,
       _endpoint = tokens.endpointRevision {
    _key = _resolveKey(backend, groupId);
  }

  final LocalPostDraftStore _storage;
  final TokenStore _tokens;
  final int _revision;
  final int _endpoint;
  late final Future<String?> _key;
  bool _closed = false;
  bool _canRestore = true;
  /// 最近一次已恢复或已触发保存的草稿快照，用于去重与发布后条件清理。
  LocalPostDraftText? snapshot;

  /// 判断当前会话是否仍处于创建时的有效登录态、端点与生命周期内。
  bool get _isCurrent =>
      !_closed &&
      !_tokens.isSessionChanging &&
      _tokens.revision == _revision &&
      _tokens.endpointRevision == _endpoint;

  /// 是否允许将历史本地草稿恢复到编辑器（用户在恢复前已有输入或已恢复一次后置为 `false`）。
  bool get canRestore => _isCurrent && _canRestore;

  /// 异步解析与当前后端、登录用户及发布目标（公共流或指定圈子）绑定的隔离存储键。
  Future<String?> _resolveKey(String backend, int? groupId) async {
    try {
      final pair = await _tokens.read();
      if (!_isCurrent || pair == null) return null;
      // 从 JWT 访问令牌解析用户 ID，避免未登录或损坏令牌落盘。
      final userId = realtimeUserIdFromAccessToken(pair.accessToken);
      if (userId == null) return null;
      final base = Uri.encodeComponent(
        backend.replaceFirst(RegExp(r'/+$'), ''),
      );
      final scope = groupId == null ? 'post' : 'group.$groupId';
      return '${StorageKeys.draftPost}.v1.$base.$userId.$scope';
    } catch (_) {
      return null;
    }
  }

  /// 尝试读取可恢复的本地草稿；异步 I/O 返回后再次检查 `canRestore` 防止覆盖用户新输入。
  Future<LocalPostDraftText?> restore() async {
    try {
      final key = await _key;
      if (!canRestore || key == null) return null;
      final saved = await _storage.read(key);
      return canRestore ? saved : null;
    } catch (_) {
      return null;
    }
  }

  /// 确认采用已恢复草稿：关闭后续恢复权限并将快照同步为 `restored`。
  void acceptRestored(LocalPostDraftText restored) {
    if (!canRestore) return;
    _canRestore = false;
    snapshot = restored;
  }

  /// 禁止后续自动恢复（例如用户已开始手动输入或加载了云端草稿）。
  void preventRestore() => _canRestore = false;

  /// 标记会话失效（如页面释放或退出），阻止所有在途异步读写继续生效。
  void invalidate() => _closed = true;

  /// 编辑器内容变更时调用：关闭恢复并对比快照去重后异步写入本地存储。
  void update(LocalPostDraftText draft) {
    preventRestore();
    if (!_isCurrent || draft == snapshot) return;
    snapshot = draft;
    unawaited(_save(draft));
  }

  Future<void> _save(LocalPostDraftText draft) async {
    try {
      final key = await _key;
      if (key != null && _isCurrent) await _storage.save(key, draft);
    } catch (_) {
      // Local draft storage is optional and must not interrupt composing.
    }
  }

  /// 主动丢弃当前草稿，清空内存快照与本地持久化数据。
  Future<bool> discard() async {
    preventRestore();
    snapshot = null;
    return _clear();
  }

  /// 发帖成功后按快照条件清理本地草稿，仅移除与已发布文本一致的记录。
  Future<void> clearPublished(LocalPostDraftText? published) async {
    if (published == null) return;
    preventRestore();
    await _clear(expected: published);
    if (snapshot == published) snapshot = null;
  }

  /// 内部清理封装：会话无效时直接返回 `true`（视为无需清理），I/O 失败返回 `false`。
  Future<bool> _clear({LocalPostDraftText? expected}) async {
    try {
      final key = await _key;
      return key == null ||
          !_isCurrent ||
          await _storage.clear(key, expected: expected);
    } catch (_) {
      return false;
    }
  }
}
