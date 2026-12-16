// 全局 Riverpod Provider 依赖注入与核心状态注册中心。
// 负责串联运行时端点配置、令牌存储、HTTP/实时/通话基础设施、各业务模块 API 客户端，
// 以及跨页面共享的认证会话状态（`authSessionProvider`）与通知未读数（`notificationsUnreadProvider`）。
// 核心不变量：切换后端端点或触发登出时，必须校验会话修订号（`revision`）以防止过期异步回调污染新会话。

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../features/calls/data/call_api.dart';
import '../../features/calls/presentation/call_controller.dart';

import '../../core/auth/token_store.dart';
import '../../core/config/app_config.dart';
import '../../core/network/api_client.dart';
import '../../core/storage/asset_url_resolver.dart';
import '../../features/auth/data/auth_api.dart';
import '../../features/ai/data/ai_user_provider_api.dart';
import '../../features/ai/data/ai_writing_api.dart';
import '../../features/ai/data/ai_group_draft_api.dart';
import '../../features/b31/data/b31_client_api.dart';
import '../../features/ai/data/b23_ai_reading_api.dart';
import '../../features/auth/data/auth_repository.dart';
import '../../features/auth/data/passkey_client.dart';
import '../../features/chat/data/b22_chat_discovery_api.dart';
import '../../features/chat/data/chat_api.dart';
import '../../features/groups/data/groups_api.dart';
import '../../features/media/data/b13_media_upload_api.dart';
import '../../features/media/data/media_api.dart';
import '../../features/media/domain/b13_media_multipart.dart';
import '../../features/moderation/data/moderation_api.dart';
import '../../features/notifications/data/notifications_api.dart';
import '../../features/posts/data/posts_api.dart';
import '../../features/posts/data/post_drafts_api.dart';
import '../../features/posts/data/b21_bookmarks_revisions_api.dart';
import '../../features/posts/domain/post_models.dart';
import '../../features/realtime/data/realtime_service.dart';
import '../../features/search/data/global_search_api.dart';
import '../../features/sentiment_flow/data/sentiment_flow_api.dart';
import '../../features/users/data/users_api.dart';
import '../../features/users/data/users_repository.dart';

/// 由 `main()` 中通过 `ProviderScope.overrides` 注入的资源包（assets/config/app_config.json 解析结果）。
final appConfigBundleProvider = Provider<AppConfigBundle>((ref) {
  throw UnimplementedError(
    'appConfigBundleProvider must be overridden in main() with the asset-loaded AppConfigBundle.',
  );
});

/// 由 `main()` 中通过 `ProviderScope.overrides` 注入的启动时初始配置。
final appConfigInitialProvider = Provider<AppConfig>((ref) {
  throw UnimplementedError(
    'appConfigInitialProvider must be overridden in main() with the merged initial AppConfig.',
  );
});

/// 运行时可切换的端点配置；UI 通过 `ref.read(appConfigProvider.notifier)` 修改。
final appConfigProvider = StateNotifierProvider<AppConfigController, AppConfig>(
  (ref) {
    return AppConfigController(
      bundle: ref.watch(appConfigBundleProvider),
      initial: ref.watch(appConfigInitialProvider),
      tokenStore: ref.watch(tokenStoreProvider),
    );
  },
);

/// 管理运行时服务器端点配置的控制器，支持在预置端点、自定义端点与构建默认值间切换。
///
/// 内部通过串行任务链 `_writes` 防止并发切换竞态，并在端点地址实际变化时通过 `TokenStore.switchEndpoint`
/// 原子隔离旧环境令牌与网络状态。
class AppConfigController extends StateNotifier<AppConfig> {
  AppConfigController({
    required this.bundle,
    required AppConfig initial,
    required TokenStore tokenStore,
    Uri? browserPage,
  }) : browserPage = browserPage ?? currentBrowserPage,
       _tokenStore = tokenStore,
       super(initial);

  final AppConfigBundle bundle;
  final Uri? browserPage;
  final TokenStore _tokenStore;
  // 串行化持久化与端点切换操作的任务尾指针，确保多次连续点击按序生效。
  Future<void> _writes = Future<void>.value();

  /// 当前构建内置的全部端点预置列表。
  List<EndpointPreset> get presets => bundle.presets;

  /// 按 `id` 查找预置端点，不存在时返回 `null`。
  EndpointPreset? presetById(String id) {
    for (final p in bundle.presets) {
      if (p.id == id) return p;
    }
    return null;
  }

  /// 切换为预置端点；id 必须存在于 bundle.presets 中。
  Future<void> selectPreset(String id) async {
    final preset = presetById(id);
    if (preset == null) return;
    final next = AppConfig.fromCustom(
      apiBaseUrl: preset.apiBaseUrl,
      wsBaseUrl: preset.wsBaseUrl,
      storageBaseUrl: preset.storageBaseUrl,
    ).copyWith(presetId: preset.id);
    await _apply(next);
  }

  /// 切换为用户自定义端点（presetId = 'custom'）。
  Future<void> setCustom({
    required String apiBaseUrl,
    String wsBaseUrl = '',
    String storageBaseUrl = '',
  }) async {
    final next = AppConfig.fromCustom(
      apiBaseUrl: apiBaseUrl,
      wsBaseUrl: wsBaseUrl,
      storageBaseUrl: storageBaseUrl,
    );
    await _apply(next);
  }

  /// 恢复本次构建的默认值，清除已保存的端点配置。
  Future<void> resetToDefaults() =>
      _apply(AppConfigLoader.buildDefaults(bundle), clearOverride: true);

  // 串行执行传输协议校验、本地覆盖配置持久化与端点状态切换。
  Future<void> _apply(AppConfig next, {bool clearOverride = false}) {
    final task = _writes.then((_) async {
      if (!mounted) return;
      // 浏览器 HTTPS 页面禁止降级访问明文 HTTP/WS 远端端点，提前抛出明确异常阻断保存。
      if (hasMixedEndpointTransport(next, browserPage)) {
        throw const BrowserEndpointTransportException();
      }
      if (clearOverride) {
        await AppConfigLoader.clearOverride();
      } else {
        await AppConfigLoader.writeOverride(next);
      }
      if (!mounted) return;
      final changed =
          state.apiBaseUrl != next.apiBaseUrl ||
          state.wsBaseUrl != next.wsBaseUrl ||
          state.storageBaseUrl != next.storageBaseUrl;
      if (changed) {
        // 仅在实际基址变动时切会话端点，使下游依赖 `appConfigProvider` 的网络层在新凭证域下重建。
        await _tokenStore.switchEndpoint(() {
          if (mounted) state = next;
        });
      } else if (state.presetId != next.presetId) {
        // URL 相同但预置标识改变时，仅更新元数据不中断当前登录会话。
        state = next;
      }
    });
    // 吞掉前序任务异常后再挂接队列尾，避免单次校验失败导致后续合法切换永远卡死。
    _writes = task.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return task;
  }
}

/// 全局登录凭证与会话修订号存储单例。
final tokenStoreProvider = Provider<TokenStore>((ref) => TokenStore());

// 统一的登出与 401 失效收尾流程：在异步断开实时连接前后均校验 `isActive` 与 `store.revision`，
// 防止旧会话迟到的登出回调误把用户刚重新登录的新会话清零。
Future<void> _synchronizeLoggedOut(
  Ref ref,
  TokenStore store,
  int revision,
  bool Function() isActive,
) async {
  bool current() =>
      isActive() &&
      identical(ref.read(tokenStoreProvider), store) &&
      store.revision == revision;
  if (!current()) return;
  try {
    await ref.read(realtimeServiceProvider).disconnect();
  } catch (_) {}
  if (!current()) return;
  ref.read(notificationsUnreadProvider.notifier).set(0);
  ref.read(authSessionProvider.notifier).markLoggedOut();
}

/// 静态资源与媒体 URL 解析器，随当前端点配置自动重建。
final assetUrlResolverProvider = Provider<AssetUrlResolver>((ref) {
  return AssetUrlResolver(ref.watch(appConfigProvider));
});

/// 全局 HTTP API 客户端，随 `appConfigProvider` 或 `tokenStoreProvider` 变化自动重建并在销毁时释放连接。
final apiClientProvider = Provider<ApiClient>((ref) {
  final store = ref.watch(tokenStoreProvider);
  var active = true;
  final client = ApiClient(
    config: ref.watch(appConfigProvider),
    tokenStore: store,
    onLogout: () async {
      // 捕获触发登出瞬间的修订号，供 `_synchronizeLoggedOut` 过滤并发切换后的过期清理。
      final revision = store.revision;
      await _synchronizeLoggedOut(ref, store, revision, () => active);
    },
  );
  ref.onDispose(() {
    active = false;
    client.dispose();
  });
  return client;
});

// ---------------------------------------------------------------------------
// 认证、用户、媒体与全站搜索 API Provider
// ---------------------------------------------------------------------------

final authApiProvider = Provider<AuthApi>(
  (ref) => AuthApi(ref.watch(apiClientProvider)),
);

/// Passkey（WebAuthn）客户端，通过闭包按需读取最新 API 基址避免持有过期配置。
final passkeyClientProvider = Provider<PasskeyClient>(
  (ref) => PasskeyClient(
    readApiBaseUrl: () => ref.read(appConfigProvider).apiBaseUrl,
  ),
);

/// 认证仓库，封装登录/注册/登出流程并在会话被主动清除时触发全局登出同步。
final authRepositoryProvider = Provider<AuthRepository>((ref) {
  final store = ref.watch(tokenStoreProvider);
  var active = true;
  ref.onDispose(() => active = false);
  return AuthRepository(
    api: ref.watch(authApiProvider),
    tokenStore: store,
    onSessionCleared: (revision) =>
        _synchronizeLoggedOut(ref, store, revision, () => active),
  );
});

final usersApiProvider = Provider<UsersApi>(
  (ref) => UsersApi(ref.watch(apiClientProvider)),
);

final usersRepositoryProvider = Provider<UsersRepository>(
  (ref) => UsersRepository(ref.watch(usersApiProvider)),
);

final mediaApiProvider = Provider<MediaApi>(
  (ref) => MediaApi(ref.watch(apiClientProvider)),
);

final globalSearchApiProvider = Provider<GlobalSearchApi>(
  (ref) => GlobalSearchApi(ref.watch(apiClientProvider)),
);

final b13MediaMultipartEnabledProvider = Provider<bool>(
  (ref) => kB13MediaMultipartEnabledDefault,
);

final b13MediaUploadApiProvider = Provider<B13MediaUploadApi>(
  (ref) => B13MediaUploadApi(
    ref.watch(apiClientProvider),
    ref.watch(mediaApiProvider),
  ),
);

// ---------------------------------------------------------------------------
// 帖子、草稿、收藏夹与修订历史 API 及跨路由编辑同步 Provider
// ---------------------------------------------------------------------------

final postsApiProvider = Provider<PostsApi>(
  (ref) => PostsApi(ref.watch(apiClientProvider)),
);

final postDraftsApiProvider = Provider<PostDraftsApi>(
  (ref) => PostDraftsApi(ref.watch(apiClientProvider)),
);

final b21BookmarksRevisionsApiProvider = Provider<B21BookmarksRevisionsApi>(
  (ref) => B21BookmarksRevisionsApi(ref.watch(apiClientProvider)),
);

/// 按帖子 ID 暂存详情页/编辑页已确认保存的最新帖子实体，供上游时间线卡片即时同步变更。
// Lets an open list card receive confirmed edits made inside its detail route.
final savedPostProvider = StateProvider.autoDispose.family<V2Post?, int>(
  (_, _) => null,
);

// ---------------------------------------------------------------------------
// 通知、群组、即时聊天与发现 API Provider
// ---------------------------------------------------------------------------

final notificationsApiProvider = Provider<NotificationsApi>(
  (ref) => NotificationsApi(ref.watch(apiClientProvider)),
);

final groupsApiProvider = Provider<GroupsApi>(
  (ref) => GroupsApi(ref.watch(apiClientProvider)),
);

final chatApiProvider = Provider<ChatApi>(
  (ref) => ChatApi(ref.watch(apiClientProvider)),
);

final b22ChatDiscoveryEnabledProvider = Provider<bool>(
  (ref) => kB22ChatDiscoveryEnabledDefault,
);

final b22ChatDiscoveryApiProvider = Provider<B22ChatDiscoveryApi>(
  (ref) => B22ChatDiscoveryApi(ref.watch(apiClientProvider)),
);

// ---------------------------------------------------------------------------
// AI 写作/阅读/运营草稿、B3.1 扩展能力、审核与情感分析 API Provider
// ---------------------------------------------------------------------------

final aiWritingApiProvider = Provider<AiWritingApi>(
  (ref) => AiWritingApi(ref.watch(apiClientProvider)),
);

final b23AiReadingEnabledProvider = Provider<bool>(
  (ref) => kB23AiReadingEnabledDefault,
);

final b23AiReadingApiProvider = Provider<B23AiReadingApi>(
  (ref) => B23AiReadingApi(ref.watch(apiClientProvider)),
);

final b31ClientEnabledProvider = Provider<bool>(
  (ref) => kB31ClientEnabledDefault,
);

final b31ClientApiProvider = Provider<B31ClientApi>(
  (ref) => B31ClientApi(ref.watch(apiClientProvider)),
);

final aiUserProviderApiProvider = Provider<AiUserProviderApi>(
  (ref) => AiUserProviderApi(ref.watch(apiClientProvider)),
);

final aiGroupDraftApiProvider = Provider<AiGroupDraftApi>(
  (ref) => AiGroupDraftApi(ref.watch(apiClientProvider)),
);

/// 按需查询服务端 AI 能力可用性状态，页面离开后自动销毁缓存以便下次重新探测。
final aiAvailabilityProvider = FutureProvider.autoDispose<AiAvailability>(
  (ref) => ref.watch(aiWritingApiProvider).availability(),
);

final moderationApiProvider = Provider<ModerationApi>(
  (ref) => ModerationApi(ref.watch(apiClientProvider)),
);

final sentimentFlowApiProvider = Provider<SentimentFlowApi>(
  (ref) => SentimentFlowApi(ref.watch(apiClientProvider)),
);

// ---------------------------------------------------------------------------
// 实时 WebSocket 服务与 WebRTC 音视频通话控制器
// ---------------------------------------------------------------------------

/// 实时消息与通知通道服务，随端点配置重建并在释放时断开连接。
final realtimeServiceProvider = Provider<RealtimeService>((ref) {
  final service = RealtimeService(
    config: ref.watch(appConfigProvider),
    tokenStore: ref.watch(tokenStoreProvider),
  );
  ref.onDispose(service.dispose);
  return service;
});

/// 音视频通话状态控制器，组合实时信令通道、ICE 服务器查询与私聊对端昵称反查。
final callControllerProvider = ChangeNotifierProvider<CallController>((ref) {
  final callApi = CallApi(ref.watch(apiClientProvider));
  final chatApi = ref.watch(chatApiProvider);
  return CallController(
    realtime: ref.watch(realtimeServiceProvider),
    tokenStore: ref.watch(tokenStoreProvider),
    iceServers: callApi.iceServers,
    peerName: (conversationId, peerId) async {
      // 通过私聊会话接口核验对端 `userId` 并优先展示昵称，缺失时回退用户名。
      final conversation = await chatApi.getDirectConversation(conversationId);
      final peer = conversation?.participant;
      if (peer == null || peer.userId != peerId) return null;
      return peer.displayName.isEmpty ? peer.username : peer.displayName;
    },
  );
});

// ---------------------------------------------------------------------------
// 全局认证会话状态与通知未读计数状态管理
// ---------------------------------------------------------------------------

/// 全局登录会话快照，`loading == true` 表示启动水合尚未完成，路由守卫期间应暂缓重定向。
class AuthSessionState {
  const AuthSessionState({
    required this.isAuthenticated,
    required this.loading,
  });

  final bool isAuthenticated;
  final bool loading;

  AuthSessionState copyWith({bool? isAuthenticated, bool? loading}) {
    return AuthSessionState(
      isAuthenticated: isAuthenticated ?? this.isAuthenticated,
      loading: loading ?? this.loading,
    );
  }

  static const initial = AuthSessionState(
    isAuthenticated: false,
    loading: true,
  );
}

/// 维护全局登录态的控制器：构造时从 `TokenStore` 异步恢复本地会话，并提供显式登录/登出状态迁移。
class AuthSessionController extends StateNotifier<AuthSessionState> {
  AuthSessionController(this._tokenStore) : super(AuthSessionState.initial) {
    _hydrate();
  }

  final TokenStore _tokenStore;
  // 状态版本号：防止慢速 `_hydrate()` 读盘结果回写覆盖期间已发生的 `markLoggedIn`/`markLoggedOut`。
  int _stateRevision = 0;

  // 启动阶段读取持久化令牌以确定初始认证态；读盘异常时保守降级为未登录。
  Future<void> _hydrate() async {
    final revision = _stateRevision;
    try {
      final pair = await _tokenStore.read();
      if (!mounted || revision != _stateRevision) return;
      state = AuthSessionState(
        isAuthenticated: pair != null && pair.accessToken.isNotEmpty,
        loading: false,
      );
    } catch (_) {
      if (mounted && revision == _stateRevision) markLoggedOut();
    }
  }

  /// 标记当前会话已认证并结束启动加载态。
  void markLoggedIn() {
    _stateRevision++;
    state = const AuthSessionState(isAuthenticated: true, loading: false);
  }

  /// 标记当前会话已登出并结束启动加载态。
  void markLoggedOut() {
    _stateRevision++;
    state = const AuthSessionState(isAuthenticated: false, loading: false);
  }
}

/// 全局认证会话 Provider，驱动 `GoRouter` 鉴权重定向与 `AppShell` 实时通道启停。
final authSessionProvider =
    StateNotifierProvider<AuthSessionController, AuthSessionState>((ref) {
      return AuthSessionController(ref.watch(tokenStoreProvider));
    });

/// 维护顶部/侧栏通知未读角标计数的控制器，内置并发请求与会话切换防串扰保护。
class NotificationsUnreadController extends StateNotifier<int> {
  NotificationsUnreadController(this._ref) : super(0);

  final Ref _ref;
  // 单调递增请求序号，用于在并发刷新或手动 `set` 后丢弃过期的旧响应。
  int _requestRevision = 0;

  /// 直接覆写未读计数（负数归一化为 0），同时使所有在途 `refresh()` 请求失效。
  void set(int count) {
    _requestRevision++;
    state = count < 0 ? 0 : count;
  }

  /// 向服务端拉取最新通知未读数；若期间发生账号/端点切换、登出或更新的请求，则丢弃本次结果。
  Future<void> refresh() async {
    final request = ++_requestRevision;
    final store = _ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = store.revision;
    final endpoint = store.endpointRevision;
    try {
      final api = _ref.read(notificationsApiProvider);
      final count = await api.unreadCount();
      // 多重一致性校验：确保响应返回时仍处于同一请求、同一账号会话、同一后端端点与同一 API 客户端。
      if (!mounted ||
          request != _requestRevision ||
          !identical(store, _ref.read(tokenStoreProvider)) ||
          store.revision != revision ||
          store.endpointRevision != endpoint ||
          store.isSessionChanging ||
          !identical(api, _ref.read(notificationsApiProvider))) {
        return;
      }
      state = count < 0 ? 0 : count;
    } catch (_) {
      // 网络瞬时失败时保留当前角标值，不闪烁归零。
      // Keep the previous value on transient failures.
    }
  }
}

/// 全局通知未读数 Provider（未启用聚合未读摘要模式时由 `AppShell` 消费）。
final notificationsUnreadProvider =
    StateNotifierProvider<NotificationsUnreadController, int>((ref) {
      return NotificationsUnreadController(ref);
    });
