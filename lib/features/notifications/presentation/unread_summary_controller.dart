import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/token_store.dart';
import '../../../core/network/api_exception.dart';
import '../../../shared/providers/providers.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/unread_summary.dart';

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

final summaryNotificationCount = Provider.autoDispose<int?>((ref) {
  return ref.watch(
    unreadSummaryProvider.select(
      (state) => state.asData?.value.counts[UnreadCategory.notifications],
    ),
  );
});

class UnreadSummaryController extends StateNotifier<AsyncValue<UnreadSummary>>
    with WidgetsBindingObserver {
  UnreadSummaryController({
    required this.store,
    required this.service,
    required this.authenticated,
    required this.fetch,
  }) : _endpoint = store.endpointRevision,
       super(const AsyncLoading()) {
    final binding = WidgetsBinding.instance;
    _foreground =
        binding.lifecycleState == null ||
        binding.lifecycleState == AppLifecycleState.resumed;
    binding.addObserver(this);
    _stop = store.listenSessionChanges(_sessionChanged);
    service.addListener(_onEvent);
    _recovery = service.subscriptionReady.listen((ready) {
      if (ready.generation != service.connectionGeneration) return;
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
  final int _endpoint;
  final Future<UnreadSummary> Function() fetch;
  static const _ttl = Duration(seconds: 5);
  late final VoidCallback _stop;
  late final StreamSubscription<SubscriptionReady> _recovery;
  late bool _foreground;
  Timer? _timer;
  int _request = 0;
  int? _initialHandshake;
  bool _fetching = false;
  bool _hintPending = false;

  bool get _active =>
      mounted &&
      authenticated &&
      _foreground &&
      store.endpointRevision == _endpoint &&
      !store.isSessionChanging;

  void _clear() {
    _request++;
    _fetching = false;
    _hintPending = false;
    _initialHandshake = null;
    _timer?.cancel();
    state = const AsyncLoading();
  }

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

  void _sessionChanged() {
    _clear();
    _start();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final foreground = state == AppLifecycleState.resumed;
    if (_foreground == foreground) return;
    _foreground = foreground;
    _clear();
    _start();
  }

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

  /// Capture before starting a permission-sensitive operation. An old
  /// account's permission result must not invalidate the new account.
  VoidCallback capturePermissionChange() {
    final owner = store.revision;
    final connection = service.connectionGeneration;
    return () {
      if (!mounted ||
          owner != store.revision ||
          connection != service.connectionGeneration) {
        return;
      }
      _clear();
      refresh();
    };
  }

  Future<void> refresh() async {
    if (!_active) return;
    final request = ++_request;
    final owner = store.revision;
    final connection = service.connectionGeneration;
    bool current() => _active && request == _request && owner == store.revision;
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
      final age = DateTime.now().toUtc().difference(sample.updatedAt);
      if (!age.isNegative) {
        // Bound retries when a delayed response is already due or device
        // and server clocks disagree.
        delay = age < _ttl ? _ttl - age : const Duration(seconds: 1);
      }
    } catch (error, stack) {
      if (!canPublish()) return;
      state = AsyncError(error, stack);
      if (error is ApiException &&
          (error.retryAfterSeconds ?? 0) > delay.inSeconds) {
        delay = Duration(seconds: error.retryAfterSeconds!);
      }
    } finally {
      if (current()) {
        _fetching = false;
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
