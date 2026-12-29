import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/constants/api_paths.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/features/b31/data/b31_client_api.dart';
import 'package:nekotribe/features/b31/data/native_push.dart';
import 'package:nekotribe/features/b31/presentation/b31_push_prefs_sheet.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';

const _config = AppConfig(
  apiBaseUrl: 'https://example.test',
  wsBaseUrl: 'wss://example.test',
  storageBaseUrl: 'https://example.test',
);

class _Store extends TokenStore {
  int? user;

  @override
  Future<TokenPair?> read() async => user == null
      ? null
      : TokenPair(
          accessToken: 'access-$user',
          refreshToken: 'refresh-$user',
          sessionId: 'session-$user',
        );

  @override
  Future<String> deviceFingerprint() async => 'local';

  Future<void> switchTo(int? next) => runSessionChange((_) async {
    user = next;
  });
}

class _Tokens implements NativePushTokenProvider {
  @override
  PushPlatform? platform = PushPlatform.fcm;
  bool allowed = true;
  int prompts = 0;
  final events = StreamController<String>.broadcast();
  Completer<String>? delayed;

  @override
  Future<bool> requestPermission() async {
    prompts++;
    return allowed;
  }

  @override
  Future<String> getToken() async {
    if (delayed != null) return delayed!.future;
    return platform == PushPlatform.apns ? 'Ab' * 32 : 'private-device-token';
  }

  @override
  Stream<String> get tokenRefreshes => events.stream;
}

class _Harness {
  _Harness({
    bool enabled = true,
    NativePushTokenProvider? bridge,
    int? initialUser,
  }) {
    store.user = initialUser;
    client = ApiClient(
      config: _config,
      tokenStore: store,
      nativePushEnabled: enabled,
      nativePushTokens: bridge ?? tokens,
    );
    client.raw.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          requests.add(options);
          final owner = options.headers['Authorization'] == 'Bearer access-1'
              ? 1
              : 2;
          final path = options.path;
          final method = options.method;
          Object? data;
          if (path == '/api/v2/notifications/preferences') {
            if (method == 'PATCH') push = options.data['pushEnabled'] as bool;
            data = {'userId': owner, 'pushEnabled': push, 'timezone': 'UTC'};
          } else if (path == '/api/v2/push/subscriptions' && method == 'GET') {
            data = subscriptions;
          } else if (path == '/api/v2/push/subscriptions' && method == 'POST') {
            final id = 'sub-${++count}';
            await delayedPost?.future;
            data = {
              'id': id,
              'userId': owner,
              'platform': options.data['platform'],
              'endpoint': '',
              'endpointHash': null,
              'hasDeviceToken': true,
              'userAgent': '',
              'createdAt': '2026-02-01T00:00:00Z',
              'updatedAt': '2026-02-01T00:00:00Z',
            };
          } else if (path.startsWith('/api/v2/push/subscriptions/') &&
              method == 'DELETE') {
            await delayedDelete?.future;
            data = {'deleted': true, 'id': path.split('/').last};
          }
          handler.resolve(
            Response(
              requestOptions: options,
              statusCode: 200,
              data: {'code': 200, 'data': data},
            ),
          );
        },
      ),
    );
    addTearDown(() async {
      client.dispose();
      await tokens.events.close();
    });
  }

  final store = _Store();
  final tokens = _Tokens();
  final requests = <RequestOptions>[];
  final subscriptions = <Map<String, Object?>>[];
  late final ApiClient client;
  bool push = true;
  int count = 0;
  Completer<void>? delayedPost;
  Completer<void>? delayedDelete;
  NativePushController get controller => client.nativePush!;
  Iterable<RequestOptions> get deletes =>
      requests.where((r) => r.method == 'DELETE');
  Iterable<RequestOptions> get posts =>
      requests.where((r) => r.method == 'POST');

  Future<void> show(WidgetTester tester) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          apiClientProvider.overrideWithValue(client),
        ],
        child: MaterialApp(
          theme: AppTheme.light(),
          locale: const Locale('en'),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          home: const Scaffold(body: B31PushAndPrefsSheet()),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }
}

void main() {
  testWidgets('default build performs no native registration', (tester) async {
    expect(kNativePushEnabled, isFalse);
    final h = _Harness(enabled: kNativePushEnabled);
    await h.store.switchTo(1);
    await h.show(tester);
    expect(h.tokens.prompts, 0);
    expect(h.posts, isEmpty);
    expect(h.client.nativePush, isNull);
    expect(find.byKey(const Key('b31-native-status')), findsNothing);
  });

  test(
    'FCM preserves case at 1 and 4000 bytes, invalid tokens never post',
    () async {
      final h = _Harness(enabled: false, initialUser: 1);
      final api = B31ClientApi(h.client);
      Future<B31PushSubscription> register(
        PushPlatform platform,
        String token,
      ) => api.registerNativePush(
        platform: platform,
        deviceToken: token,
        accessToken: 'access-1',
        userId: 1,
      );
      for (final token in ['X', 'a:B_-' * 800]) {
        final row = await register(PushPlatform.fcm, token);
        expect(h.posts.last.data, {'platform': 'fcm', 'deviceToken': token});
        expect(row.hasDeviceToken, isTrue);
        expect(row.endpointHash, isNull);
        expect(row.endpoint, isEmpty);
      }
      for (final token in ['', 'a' * 4001, 'a/b', 'token\n', '通知']) {
        await expectLater(
          register(PushPlatform.fcm, token),
          throwsFormatException,
        );
      }
      for (final token in ['a' * 63, 'a' * 65, 'g' * 64]) {
        await expectLater(
          register(PushPlatform.apns, token),
          throwsFormatException,
        );
      }
      await expectLater(
        register(PushPlatform.webPush, 'abc'),
        throwsFormatException,
      );
      expect(h.posts, hasLength(2));
    },
  );

  test(
    'GET keeps same-origin registrations distinct and DELETE uses only the id',
    () async {
      final h = _Harness(enabled: false, initialUser: 1);
      final api = B31ClientApi(h.client);
      const origin = 'https://push.example.com';
      for (final suffix in ['a', 'b']) {
        h.subscriptions.add({
          'id': 'web-$suffix',
          'userId': 1,
          'platform': 'web_push',
          'endpoint': origin,
          'endpointHash': suffix * 64,
          'userAgent': 'browser',
        });
      }
      h.subscriptions.add({
        'id': 'mobile',
        'userId': 1,
        'platform': 'apns',
        'endpoint': '',
        'endpointHash': null,
        'hasDeviceToken': true,
        'userAgent': '',
      });
      final rows = await api.listPushSubscriptions();
      expect(rows.map((r) => r.endpoint), [origin, origin, '']);
      expect(rows.map((r) => r.endpointHash), ['a' * 64, 'b' * 64, null]);
      expect(rows.map((r) => r.hasDeviceToken), [null, null, true]);
      await api.deletePushSubscription(rows[1].id);
      await expectLater(
        api.deletePushSubscription(' web-b '),
        throwsArgumentError,
      );
      expect(h.deletes.single.path, '/api/v2/push/subscriptions/web-b');
      expect(h.deletes.single.data, isNull);
    },
  );

  test('push receipts reject invalid metadata and discard private fields', () {
    const web = {
      'id': 'sub-1',
      'userId': 1,
      'platform': 'web_push',
      'endpoint': 'https://push.example.com/private?secret=value',
    };
    final native = {
      ...web,
      'platform': 'fcm',
      'hasDeviceToken': true,
      'userAgent': 'private-agent',
      'keys': {'auth': 'private'},
      'deviceToken': 'private-device-token',
    };
    expect(
      B31PushSubscription.fromJson(web).endpoint,
      'https://push.example.com',
    );
    final receipt = B31PushSubscription.fromJson(native);
    expect(receipt.endpoint, isEmpty);
    expect(receipt.userAgent, isEmpty);
    expect(receipt.endpointHash, isNull);
    for (final invalid in [
      {...web, 'endpointHash': 'a' * 63},
      {...web, 'endpointHash': 'A' * 64},
      {...web, 'endpointHash': 42},
      {...native, 'endpointHash': 'a' * 64},
      {...native, 'hasDeviceToken': false},
      {...native, 'hasDeviceToken': null},
    ]) {
      expect(
        () => B31PushSubscription.fromJson(invalid),
        throwsFormatException,
      );
    }
  });

  testWidgets('login, rotation, account switch and logout keep ownership', (
    tester,
  ) async {
    final h = _Harness();
    await tester.pump();
    expect(h.requests, isEmpty);
    await h.store.switchTo(1);
    await tester.pumpAndSettle();
    expect(h.tokens.prompts, 1);
    expect(h.posts.single.data, {
      'platform': 'fcm',
      'deviceToken': 'private-device-token',
    });
    expect(h.posts.single.followRedirects, isFalse);
    expect(h.controller.binding?.id, 'sub-1');
    expect(h.controller.binding?.endpoint, isEmpty);
    expect(h.controller.binding?.userAgent, isEmpty);
    h.tokens.events.add('fresh-device-token');
    await tester.pumpAndSettle();
    expect(h.posts.last.data['deviceToken'], 'fresh-device-token');
    expect(h.controller.binding?.id, 'sub-2');
    expect(h.deletes.single.path, '/api/v2/push/subscriptions/sub-1');
    final switching = h.store.switchTo(2);
    expect(h.controller.binding, isNull);
    expect(h.controller.value, NativePushStatus.idle);
    await switching;
    await tester.pumpAndSettle();
    expect(h.deletes.last.path, '/api/v2/push/subscriptions/sub-2');
    expect(h.deletes.last.headers['Authorization'], 'Bearer access-1');
    expect(h.posts.last.headers['Authorization'], 'Bearer access-2');
    expect(h.controller.binding?.userId, 2);
    await h.store.switchTo(null);
    await tester.pumpAndSettle();
    expect(h.deletes.last.path, '/api/v2/push/subscriptions/sub-3');
    expect(h.deletes.last.headers['Authorization'], 'Bearer access-2');
    expect(h.controller.binding, isNull);
    expect(h.tokens.events.hasListener, isFalse);
    expect(h.posts, hasLength(3));
  });

  testWidgets('logout waits for the original subscription deletion', (
    tester,
  ) async {
    final h = _Harness();
    await h.store.switchTo(1);
    await tester.pumpAndSettle();
    h.delayedDelete = Completer<void>();
    expect(h.controller.binding?.id, 'sub-1');
    final logout = h.store.runSessionChange((_) async {
      await h.client.request<void>(
        ApiPaths.authTokensCurrent,
        method: 'DELETE',
        decode: (_) {},
      );
      h.store.user = null;
    });
    await tester.pump(const Duration(milliseconds: 10));
    expect(h.controller.binding, isNull);
    expect(h.deletes.single.path, '/api/v2/push/subscriptions/sub-1');
    h.delayedDelete!.complete();
    await tester.pumpAndSettle();
    await logout;
    expect(h.deletes.last.path, ApiPaths.authTokensCurrent);
    expect(h.posts, hasLength(1));
  });

  testWidgets('late provider tokens never register after logout', (
    tester,
  ) async {
    final h = _Harness();
    h.tokens.delayed = Completer<String>();
    await h.store.switchTo(1);
    await tester.pumpAndSettle();
    await h.store.switchTo(null);
    h.tokens.delayed!.complete('late-device-token');
    await tester.pumpAndSettle();
    expect(h.posts, isEmpty);
    expect(h.controller.binding, isNull);
  });

  testWidgets(
    'revision invalidation does not reuse credentials still in storage',
    (tester) async {
      final h = _Harness(initialUser: 1);
      await tester.pumpAndSettle();
      expect(h.controller.binding?.userId, 1);
      h.store.beginSessionChange();
      h.tokens.events.add('stale-token');
      await tester.pumpAndSettle();
      expect(h.posts, hasLength(1));
      expect(h.deletes.single.headers['Authorization'], 'Bearer access-1');
      expect(h.controller.binding, isNull);
    },
  );

  testWidgets(
    'a refresh beats a delayed initial token and rejects invalid rotations',
    (tester) async {
      final h = _Harness();
      h.tokens.delayed = Completer<String>();
      await h.store.switchTo(1);
      await tester.pumpAndSettle();
      h.tokens.events.add('fresh-token');
      await tester.pumpAndSettle();
      h.tokens.delayed!.complete('stale-token');
      h.tokens.events.add('https://private.invalid/token');
      await tester.pumpAndSettle();
      expect(h.posts.single.data['deviceToken'], 'fresh-token');
      expect(h.controller.value, NativePushStatus.failed);
      expect(h.controller.binding?.id, 'sub-1');
    },
  );

  test('push validation errors omit endpoints and keys', () {
    for (final validate in [
      () => B31ClientApi.validatePushEndpoint('http://private.invalid/secret'),
      () =>
          B31ClientApi.validatePushKeys(p256dh: 'private-key', auth: 'secret'),
    ]) {
      expect(
        validate,
        throwsA(
          isA<ArgumentError>().having(
            (e) => e.toString(),
            'redacted',
            isNot(contains('private')),
          ),
        ),
      );
    }
  });

  testWidgets('late POST receipts are removed with the old bearer', (
    tester,
  ) async {
    final h = _Harness()..delayedPost = Completer<void>();
    await h.store.switchTo(1);
    await tester.pumpAndSettle();
    expect(h.posts, hasLength(1));
    await h.store.switchTo(2);
    h.delayedPost!.complete();
    await tester.pumpAndSettle();
    expect(h.deletes.single.path, '/api/v2/push/subscriptions/sub-1');
    expect(h.deletes.single.headers['Authorization'], 'Bearer access-1');
    expect(h.controller.binding?.userId, 2);
  });

  testWidgets('switch enables APNs, hides secrets and revokes on disable', (
    tester,
  ) async {
    final h = _Harness()..push = false;
    h.tokens.platform = PushPlatform.apns;
    await h.store.switchTo(1);
    await h.show(tester);
    expect(h.tokens.prompts, 0);
    final toggle = find.byKey(const Key('b31-pref-pushEnabled'));
    await tester.tap(toggle);
    await tester.pumpAndSettle();
    expect(h.posts.single.data, {'platform': 'apns', 'deviceToken': 'ab' * 32});
    expect(h.controller.binding?.hasDeviceToken, isTrue);
    expect(h.controller.binding?.endpointHash, isNull);
    expect(
      find.text('Push notifications are enabled on this device.'),
      findsOneWidget,
    );
    await tester.scrollUntilVisible(
      find.text('Apple device'),
      100,
      scrollable: find
          .descendant(
            of: find.byType(ListView),
            matching: find.byType(Scrollable),
          )
          .first,
    );
    expect(find.textContaining('private'), findsNothing);
    expect(find.textContaining('ab' * 32), findsNothing);
    expect(find.textContaining('https://'), findsNothing);
    await tester.drag(find.byType(ListView), const Offset(0, 700));
    await tester.pumpAndSettle();
    await tester.tap(toggle);
    await tester.pumpAndSettle();
    expect(h.deletes.single.path, '/api/v2/push/subscriptions/sub-1');
    expect(h.controller.binding, isNull);
    expect(h.tokens.events.hasListener, isFalse);
  });

  for (final denied in [true, false]) {
    testWidgets('shows fallback for denied=$denied or unsupported platform', (
      tester,
    ) async {
      final h = _Harness();
      if (denied) {
        h.tokens.allowed = false;
      } else {
        h.tokens.platform = null;
      }
      await h.store.switchTo(1);
      await h.show(tester);
      expect(
        find.textContaining(
          denied ? 'Notifications are blocked' : 'does not support',
        ),
        findsOneWidget,
      );
      expect(h.posts, isEmpty);
      expect(h.tokens.events.hasListener, isFalse);
    });
  }

  testWidgets('missing native channel degrades without a registration', (
    tester,
  ) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('nekotribe/native_push'),
      (_) async => throw MissingPluginException(),
    );
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    try {
      final h = _Harness(bridge: const MethodChannelPushTokens());
      await h.store.switchTo(1);
      await tester.pumpAndSettle();
      expect(h.controller.value, NativePushStatus.unsupported);
      expect(h.posts, isEmpty);
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });
}
