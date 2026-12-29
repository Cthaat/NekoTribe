import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../../../core/network/api_client.dart';
import 'b31_client_api.dart';

const kNativePushEnabled = bool.fromEnvironment(
  'NEKOTRIBE_NATIVE_PUSH_ENABLED',
  defaultValue: false,
);

abstract interface class NativePushTokenProvider {
  PushPlatform? get platform;
  Future<bool> requestPermission();
  Future<String?> getToken();
  Stream<String> get tokenRefreshes;
}

/// Optional host bridge. A host without a registered handler stays usable.
class MethodChannelPushTokens implements NativePushTokenProvider {
  const MethodChannelPushTokens();

  static const _methods = MethodChannel('nekotribe/native_push');
  static const _events = EventChannel('nekotribe/native_push/refresh');

  @override
  PushPlatform? get platform => kIsWeb
      ? null
      : switch (defaultTargetPlatform) {
          TargetPlatform.android => PushPlatform.fcm,
          TargetPlatform.iOS => PushPlatform.apns,
          _ => null,
        };

  @override
  Future<bool> requestPermission() async =>
      await _methods.invokeMethod<bool>('requestPermission') == true;

  @override
  Future<String?> getToken() => _methods.invokeMethod<String>('getToken');

  @override
  Stream<String> get tokenRefreshes =>
      _events.receiveBroadcastStream().where((v) => v is String).cast<String>();
}

enum NativePushStatus {
  idle,
  registering,
  registered,
  denied,
  unsupported,
  failed,
}

/// Lives with the API session, independently of the preferences sheet.
class NativePushController extends ValueNotifier<NativePushStatus> {
  NativePushController(ApiClient client, this._tokens)
    : _api = B31ClientApi(client),
      _client = client,
      super(NativePushStatus.idle) {
    _stopListening = client.tokenStore.listenSessionChanges(_sessionChanged);
    _changing = client.tokenStore.isSessionChanging;
    unawaited(_restore());
  }

  final ApiClient _client;
  final B31ClientApi _api;
  final NativePushTokenProvider _tokens;
  late final VoidCallback _stopListening;
  StreamSubscription<String>? _refreshes;
  int _generation = 0;
  int? _revision;
  String? _access;
  String? _queuedToken;
  B31PushSubscription? _binding;
  Future<void> _pending = Future.value();
  bool _disposed = false;
  bool _changing = false;

  B31PushSubscription? get binding => _binding;

  bool _current(int generation) =>
      !_disposed &&
      _generation == generation &&
      !_client.tokenStore.isSessionChanging;

  void _sessionChanged() {
    final wasChanging = _changing;
    _changing = _client.tokenStore.isSessionChanging;
    _clear();
    // A standalone revision invalidation is not a completed login.
    if (wasChanging && !_changing) unawaited(_restore());
  }

  Future<void> _restore() async {
    final generation = _generation;
    if (!_current(generation)) return;
    try {
      final pair = await _client.tokenStore.read();
      if (!_current(generation) || pair == null || pair.accessToken.isEmpty) {
        return;
      }
      final prefs = await _api.getNotificationPreferences();
      if (_current(generation)) applyPreferences(prefs);
    } catch (_) {
      if (_current(generation)) value = NativePushStatus.failed;
    }
  }

  void applyPreferences(B31NotificationPreferences prefs) {
    if (_disposed || _client.tokenStore.isSessionChanging) return;
    if (!prefs.pushEnabled || prefs.userId <= 0) {
      _clear();
      return;
    }
    if (_revision == _client.tokenStore.revision &&
        (value == NativePushStatus.registered ||
            value == NativePushStatus.registering)) {
      return;
    }
    _clear();
    _revision = _client.tokenStore.revision;
    unawaited(_enable(prefs.userId, _generation));
  }

  Future<void> _enable(int userId, int generation) async {
    final platform = _tokens.platform;
    if (platform == null || platform == PushPlatform.webPush) {
      value = NativePushStatus.unsupported;
      return;
    }
    value = NativePushStatus.registering;
    try {
      final allowed = await _tokens.requestPermission();
      if (!_current(generation)) return;
      if (!allowed) {
        value = NativePushStatus.denied;
        return;
      }
      final pair = await _client.tokenStore.read();
      if (!_current(generation)) return;
      if (pair == null || pair.accessToken.isEmpty) {
        value = NativePushStatus.idle;
        return;
      }
      _access = pair.accessToken;
      var refreshed = false;
      _refreshes = _tokens.tokenRefreshes.listen(
        (token) {
          if (!_current(generation)) return;
          refreshed = true;
          _enqueue(token, platform, userId, generation);
        },
        onError: (Object _) {
          if (_current(generation)) value = NativePushStatus.failed;
        },
      );
      final token = await _tokens.getToken();
      if (!_current(generation) || refreshed) return;
      if (token == null) {
        value = NativePushStatus.failed;
        return;
      }
      _enqueue(token, platform, userId, generation);
    } on MissingPluginException {
      if (_current(generation)) value = NativePushStatus.unsupported;
    } catch (_) {
      if (_current(generation)) value = NativePushStatus.failed;
    }
  }

  // Serialize rotations so a slower POST cannot replace a newer binding.
  void _enqueue(
    String token,
    PushPlatform platform,
    int userId,
    int generation,
  ) {
    final scheduled = _queuedToken != null;
    _queuedToken = token;
    if (scheduled) return;
    _pending = _pending.then((_) async {
      if (!_current(generation)) return;
      final latest = _queuedToken!;
      _queuedToken = null;
      final access = _access!;
      try {
        final next = await _api.registerNativePush(
          platform: platform,
          deviceToken: latest,
          accessToken: access,
          userId: userId,
        );
        if (!_current(generation)) {
          await _revoke(next, access);
          return;
        }
        final previous = _binding;
        _binding = next;
        if (value == NativePushStatus.registered) {
          notifyListeners();
        } else {
          value = NativePushStatus.registered;
        }
        if (previous != null && previous.id != next.id) {
          await _revoke(previous, access);
        }
      } catch (_) {
        if (_current(generation)) value = NativePushStatus.failed;
      }
    });
  }

  void removed(String id) {
    if (_binding?.id != id) return;
    _binding = null;
    _clear();
  }

  void accessRefreshed(int revision, String access) {
    if (_revision == revision && _access != null) _access = access;
  }

  Future<void> _revoke(B31PushSubscription binding, String access) async {
    try {
      await _api.revokeNativePush(binding.id, access);
    } catch (_) {
      // A revoked or offline session must still clear its local state.
    }
  }

  void _clear() {
    ++_generation;
    final binding = _binding;
    final access = _access;
    _binding = null;
    _access = null;
    _queuedToken = null;
    _revision = null;
    unawaited(_refreshes?.cancel());
    _refreshes = null;
    if (binding != null && access != null) {
      final cleanup = _revoke(binding, access);
      _pending = Future.wait([_pending, cleanup]).then((_) {});
    }
    value = NativePushStatus.idle;
  }

  Future<void> beforeLogout() async {
    _clear();
    // Give the DELETE a chance to finish before invalidating the bearer.
    await _pending.timeout(const Duration(seconds: 2), onTimeout: () {});
  }

  @override
  void dispose() {
    _disposed = true;
    _stopListening();
    unawaited(_refreshes?.cancel());
    _binding = null;
    _access = null;
    _queuedToken = null;
    super.dispose();
  }
}
