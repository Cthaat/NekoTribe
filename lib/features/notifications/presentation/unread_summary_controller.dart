// 全局未读汇总状态控制器及 Riverpod Provider 定义。
// 协同应用前后台生命周期、会话与端点变更、`RealtimeService` 重连/Broker 恢复、实时失效提示及 5 秒 TTL 轮询，保证未读计数实时且严格隔离于当前登录会话。

import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/token_store.dart';
import '../../../core/network/api_exception.dart';
import '../../../shared/providers/providers.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/unread_summary.dart';

/// 全局未读汇总自动释放 Provider，在登录态或 API 客户端变更时重建 `UnreadSummaryController`。
final unreadSummaryProvider =
    StateNotifierProvider.autoDispose<
      UnreadSummaryController,
      AsyncValue<UnreadSummary>
    >((ref) {
      final client = ref.watch(apiClientProvider);
      return UnreadSummaryController(
        store: ref.watch(tokenStoreProvider),
        service: ref.watch(realtimeServiceProvider),
        authenticated: ref.watch(
          authSessionProvider.select((s) => s.isAuthenticated),
        ),
        fetch: () => fetchUnreadSummary(client),
      );
    });

/// 派生 Provider：仅监听未读汇总中的通知分类计数，减少角标组件因其他分类波动而发生不必要重建。
final summaryNotificationCount = Provider.autoDispose<int?>((ref) {
  return ref.watch(
    unreadSummaryProvider.select(
      (state) => state.asData?.value.counts[UnreadCategory.notifications],
    ),
  );
});

/// 管理全局未读汇总拉取、实时失效刷新与会话安全隔离的状态控制器。
/// 通过 `WidgetsBindingObserver` 感知前后台切换，仅在应用处于前台且当前会话有效时维持轮询。
class UnreadSummaryController extends StateNotifier<AsyncValue<UnreadSummary>>
    with WidgetsBindingObserver {
  /// 初始化控制器并绑定前后台观察者、会话变更监听、实时失效提示及通道恢复流。
  UnreadSummaryController({
    required this.store,
    required this.service,
    required this.authenticated,
    required this.fetch,
  }) : _endpoint = store.endpointRevision,
       super(const AsyncLoading()) {
    final binding = WidgetsBinding.instance;
    // 无生命周期值（如测试环境）或处于 resumed 状态均视为前台活跃。
    _foreground =
        binding.lifecycleState == null ||
        binding.lifecycleState == AppLifecycleState.resumed;
    binding.addObserver(this);
    _stop = store.listenSessionChanges(_sessionChanged);
    service.addListener(_onEvent);
    // 当 WebSocket 断线重连或服务端 Broker 订阅恢复时，主动刷新以补齐断连期间可能遗漏的失效提示。
    _recovery = service.subscriptionReady.listen((ready) {
      if (ready.generation != service.connectionGeneration) return;
      // 首次启动时 `_start` 已并发发起一次拉取，跳过与该次初始传输握手配对的重复刷新。
      if (ready.transport && ready.generation == _initialHandshake) {
        _initialHandshake = null;
        return;
      }
      refresh();
    });
    _start();
  }

  final TokenStore store;
  final RealtimeService service;
  final bool authenticated;

  /// 控制器创建时绑定的后端端点版本号，用于防止切换环境后仍使用旧客户端刷新。
  final int _endpoint;
  final Future<UnreadSummary> Function() fetch;

  /// 未读汇总快照的刷新周期基准（5 秒）。
  static const _ttl = Duration(seconds: 5);
  late final VoidCallback _stop;
  late final StreamSubscription<SubscriptionReady> _recovery;
  late bool _foreground;
  Timer? _timer;

  /// 递增请求代际号，用于在清理或新刷新启动后作废旧的异步请求。
  int _request = 0;

  /// 记录由 `_start()` 触发的首次建连代际，用于去重紧随其后的首个传输就绪事件。
  int? _initialHandshake;
  bool _fetching = false;

  /// 标记当前请求在途期间收到新的失效提示，待在途请求结束后需立即重拉而非发布旧结果。
  bool _hintPending = false;

  /// 判断控制器是否满足活跃拉取条件：已挂载、已登录、在前台、端点未切换且不处于会话切换中。
  bool get _active =>
      mounted &&
      authenticated &&
      _foreground &&
      store.endpointRevision == _endpoint &&
      !store.isSessionChanging;

  /// 递增请求号并取消定时器与在途状态，将未读汇总重置为加载中以防展示旧会话或后台过期数据。
  void _clear() {
    _request++;
    _fetching = false;
    _hintPending = false;
    _initialHandshake = null;
    _timer?.cancel();
    state = const AsyncLoading();
  }

  /// 通过微任务延迟启动实时连接与首轮拉取，确保构造函数完成后再发起外部副作用。
  void _start() {
    if (!_active) return;
    final request = _request;
    scheduleMicrotask(() {
      if (!_active || request != _request) return;
      unawaited(service.connect());
      // Login/resume already initiates one GET alongside the first handshake.
      _initialHandshake = service.isConnected
          ? null
          : service.connectionGeneration;
      refresh();
    });
  }

  /// 会话变更回调：立即清空旧账号快照，若新会话仍处于活跃态则重新启动拉取周期。
  void _sessionChanged() {
    _clear();
    _start();
  }

  /// 监听应用前后台切换：退到后台时立即清空并停轮询，回到前台时重新建连并拉取最新汇总。
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final foreground = state == AppLifecycleState.resumed;
    if (_foreground == foreground) return;
    _foreground = foreground;
    _clear();
    _start();
  }

  /// 处理实时事件：收到合法 `unread_summary_invalidated` 提示时立即置空旧快照并触发或排期重新拉取。
  void _onEvent(Map<String, dynamic> event) {
    if (!_active || !isUnreadSummaryHint(event)) return;
    // Hints do not identify what changed. An old sample could contain
    // revoked counts, including a response that is still in flight.
    state = const AsyncLoading();
    if (_fetching) {
      _hintPending = true;
    } else {
      refresh();
    }
  }

  /// 在执行权限敏感操作（如退群、权限变更）前捕获当前会话版本号；
  /// 返回的回调仅在会话与端点未变化时清空并刷新未读汇总，防止旧账号操作误刷当前账号状态。
  /// Capture before starting a permission-sensitive operation. An old
  /// account's permission result must not invalidate the new account.
  VoidCallback capturePermissionChange() {
    final owner = store.revision;
    return () {
      if (!mounted ||
          owner != store.revision ||
          store.isSessionChanging ||
          _endpoint != store.endpointRevision) {
        return;
      }
      _clear();
      refresh();
    };
  }

  /// 主动拉取一次未读汇总并根据样本年龄或限流退避时间调度下一次轮询。
  /// 若在途期间收到失效提示、发生断线重连或会话切换，则丢弃本次响应并按需立即重拉。
  Future<void> refresh() async {
    if (!_active) return;
    final request = ++_request;
    final owner = store.revision;
    final connection = service.connectionGeneration;
    // 校验本次请求是否仍对应最新请求代际与同一登录会话。
    bool current() => _active && request == _request && owner == store.revision;
    // 只有实时连接未换代且未收到新失效提示时，才允许把本次样本发布到 UI 状态。
    bool canPublish() =>
        current() &&
        connection == service.connectionGeneration &&
        !_hintPending;
    _fetching = true;
    _hintPending = false;
    _timer?.cancel();
    var delay = _ttl;
    try {
      final sample = await fetch();
      if (!canPublish()) return;
      state = AsyncData(sample);
      // 结合服务端样本生成时间计算剩余 TTL；若样本已过期或端云时钟偏差较大，至少间隔 1 秒防止紧循环。
      final age = DateTime.now().toUtc().difference(sample.updatedAt);
      if (!age.isNegative) {
        // Bound retries when a delayed response is already due or device
        // and server clocks disagree.
        delay = age < _ttl ? _ttl - age : const Duration(seconds: 1);
      }
    } catch (error, stack) {
      if (!canPublish()) return;
      state = AsyncError(error, stack);
      // 若服务端返回限流退避时长（Retry-After），尊重更长的重试间隔。
      if (error is ApiException &&
          (error.retryAfterSeconds ?? 0) > delay.inSeconds) {
        delay = Duration(seconds: error.retryAfterSeconds!);
      }
    } finally {
      if (current()) {
        _fetching = false;
        // 在途期间若出现失效提示或实时连接重建，立即补拉一次，否则按计算出的 delay 调度下次轮询。
        if (_hintPending || connection != service.connectionGeneration) {
          unawaited(refresh());
        } else {
          _timer = Timer(delay, refresh);
        }
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    _stop();
    service.removeListener(_onEvent);
    unawaited(_recovery.cancel());
    super.dispose();
  }
}
