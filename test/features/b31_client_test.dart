import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_exception.dart';
import 'package:nekotribe/features/b31/data/b31_client_api.dart';
import 'package:nekotribe/features/b31/presentation/b31_account_exports_sheet.dart';
import 'package:nekotribe/features/b31/presentation/b31_lists_sheet.dart';
import 'package:nekotribe/features/b31/presentation/b31_post_thread_sheet.dart';
import 'package:nekotribe/features/b31/presentation/b31_push_prefs_sheet.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';

const _testConfig = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

class _StubTokenStore extends TokenStore {
  @override
  Future<TokenPair?> read() async => null;

  @override
  Future<void> write(TokenPair pair) async {}

  @override
  Future<void> clear() async {}

  @override
  Future<String> deviceFingerprint() async => 'test-device';
}

String _sampleP256dh() {
  final bytes = Uint8List.fromList(List<int>.filled(65, 7));
  bytes[0] = 0x04;
  return base64Url.encode(bytes).replaceAll('=', '');
}

String _sampleAuth() {
  final bytes = Uint8List.fromList(List<int>.filled(16, 9));
  return base64Url.encode(bytes).replaceAll('=', '');
}

class _FakeB31Api extends B31ClientApi {
  _FakeB31Api()
    : super(ApiClient(config: _testConfig, tokenStore: _StubTokenStore()));

  B31NotificationPreferences prefs = const B31NotificationPreferences(
    userId: 1,
    mentions: true,
    replies: true,
    likes: true,
    follows: true,
    directMessages: true,
    groupEvents: true,
    pushEnabled: true,
    quietHoursEnabled: false,
    quietStart: '22:00',
    quietEnd: '07:00',
    timezone: 'UTC',
    updatedAt: '2026-02-01T00:00:00Z',
  );
  final List<B31PushSubscription> subs = [];
  final List<B31UserList> lists = [];
  List<String>? lastCreatedThreadItems;
  Object? nextExportError;
  Object? nextDownloadError;
  B31ExportJob? currentExport;

  @override
  Future<B31NotificationPreferences> getNotificationPreferences({
    CancelToken? cancelToken,
  }) async => prefs;

  @override
  Future<List<B31PushSubscription>> listPushSubscriptions({
    CancelToken? cancelToken,
  }) async => List.of(subs);

  @override
  Future<B31NotificationPreferences> updateNotificationPreferences(
    Map<String, dynamic> patch, {
    CancelToken? cancelToken,
  }) async {
    prefs = prefs.copyWith(
      pushEnabled: patch['pushEnabled'] as bool? ?? prefs.pushEnabled,
      quietHoursEnabled:
          patch['quietHoursEnabled'] as bool? ?? prefs.quietHoursEnabled,
      quietStart: patch['quietStart'] as String? ?? prefs.quietStart,
      quietEnd: patch['quietEnd'] as String? ?? prefs.quietEnd,
      timezone: patch['timezone'] as String? ?? prefs.timezone,
    );
    return prefs;
  }

  @override
  Future<B31PushSubscription> upsertPushSubscription({
    required String endpoint,
    required String p256dh,
    required String auth,
    String? userAgent,
    CancelToken? cancelToken,
  }) async {
    final created = B31PushSubscription(
      id: 'sub-${subs.length + 1}',
      userId: 1,
      endpoint: B31ClientApi.validatePushEndpoint(endpoint),
      userAgent: userAgent ?? '',
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
    );
    subs.insert(0, created);
    return created;
  }

  @override
  Future<void> deletePushSubscription(
    String id, {
    CancelToken? cancelToken,
  }) async {
    subs.removeWhere((s) => s.id == id);
  }

  @override
  Future<List<B31UserList>> listUserLists({CancelToken? cancelToken}) async =>
      List.of(lists);

  @override
  Future<B31UserList> createUserList({
    required String name,
    String description = '',
    String visibility = 'private',
    CancelToken? cancelToken,
  }) async {
    final created = B31UserList(
      id: lists.length + 1,
      ownerId: 1,
      name: B31ClientApi.validateListName(name),
      description: B31ClientApi.validateListDescription(description),
      visibility: visibility,
      memberCount: 0,
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
    );
    lists.add(created);
    return created;
  }

  @override
  Future<B31UserList> addUserListMember({
    required int listId,
    required int userId,
    CancelToken? cancelToken,
  }) async {
    final idx = lists.indexWhere((l) => l.id == listId);
    final old = lists[idx];
    final updated = B31UserList(
      id: old.id,
      ownerId: old.ownerId,
      name: old.name,
      description: old.description,
      visibility: old.visibility,
      memberCount: old.memberCount + 1,
      createdAt: old.createdAt,
      updatedAt: '2026-02-01T00:01:00Z',
    );
    lists[idx] = updated;
    return updated;
  }

  @override
  Future<List<B31ThreadPost>> getUserListTimeline(
    int listId, {
    CancelToken? cancelToken,
  }) async => const [
    B31ThreadPost(
      id: 71,
      authorId: 9,
      threadId: 5,
      threadPosition: 1,
      content: 'List timeline post #71',
      visibility: 'public',
      createdAt: '2026-02-01T00:02:00Z',
    ),
  ];

  @override
  Future<B31PostThread> createPostThread({
    required List<String> items,
    String visibility = 'public',
    CancelToken? cancelToken,
  }) async {
    lastCreatedThreadItems = List.of(items);
    return B31PostThread(
      threadId: 9,
      posts: [
        for (var i = 0; i < items.length; i++)
          B31ThreadPost(
            id: 100 + i,
            authorId: 1,
            threadId: 9,
            threadPosition: i + 1,
            content: items[i],
            visibility: visibility,
            createdAt: '2026-02-01T00:00:00Z',
          ),
      ],
    );
  }

  @override
  Future<B31PostThread> getPostThread(
    int postId, {
    CancelToken? cancelToken,
  }) async => B31PostThread(
    threadId: 9,
    posts: [
      B31ThreadPost(
        id: postId,
        authorId: 1,
        threadId: 9,
        threadPosition: 1,
        content: 'Ordered thread entry 1',
        visibility: 'public',
        createdAt: '2026-02-01T00:00:00Z',
      ),
    ],
  );

  @override
  Future<B31ExportJob> createAccountExport({
    required String format,
    CancelToken? cancelToken,
  }) async {
    if (nextExportError != null) throw nextExportError!;
    currentExport = B31ExportJob(
      id: 'exp-1',
      userId: 1,
      format: format,
      status: 'ready',
      createdAt: '2026-02-01T00:00:00Z',
      expiresAt: '2026-02-02T00:00:00Z',
      artifactBytes: 256,
    );
    return currentExport!;
  }

  @override
  Future<B31ExportDownload> downloadAccountExport(
    String id, {
    CancelToken? cancelToken,
  }) async {
    if (nextDownloadError != null) throw nextDownloadError!;
    return B31ExportDownload(
      contentType: 'application/json; charset=utf-8',
      bytes: Uint8List.fromList(utf8.encode('{"ok":true}')),
    );
  }
}

Widget _wrapWithLocale(Widget child, List<Override> overrides) {
  return ProviderScope(
    overrides: overrides,
    child: MaterialApp(
      theme: AppTheme.light(),
      localizationsDelegates: const [AppLocalizationsDelegate()],
      supportedLocales: const [Locale('en'), Locale('zh')],
      locale: const Locale('en'),
      home: Scaffold(body: child),
    ),
  );
}

void main() {
  test('B3.1 flag defaults to true and validators enforce SSRF, keys, quiet hours, limits', () {
    expect(kB31ClientEnabledDefault, isTrue);
    final container = ProviderContainer();
    addTearDown(container.dispose);
    expect(container.read(b31ClientEnabledProvider), isTrue);

    expect(
      B31ClientApi.validatePushEndpoint('https://push.nekotribe.example/sub#frag'),
      'https://push.nekotribe.example/sub',
    );
    for (final bad in [
      'http://push.example.com/sub',
      'https://localhost/sub',
      'https://app.local/sub',
      'https://127.0.0.1/sub',
      'https://[::1]/sub',
      'https://push.example.com:8080/sub',
      'https://user:pass@push.example.com/sub',
    ]) {
      expect(
        () => B31ClientApi.validatePushEndpoint(bad),
        throwsArgumentError,
      );
    }

    final p256dh = _sampleP256dh();
    final auth = _sampleAuth();
    expect(p256dh.length, 87);
    expect(auth.length, 22);
    final keys = B31ClientApi.validatePushKeys(p256dh: p256dh, auth: auth);
    expect(keys.p256dh, p256dh);

    final quietPrefs = const B31NotificationPreferences(
      userId: 1,
      mentions: true,
      replies: true,
      likes: true,
      follows: true,
      directMessages: true,
      groupEvents: true,
      pushEnabled: true,
      quietHoursEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      timezone: 'UTC',
      updatedAt: '',
    );
    expect(
      B31ClientApi.isInQuietHoursLocal(localMinutes: 23 * 60, prefs: quietPrefs),
      isTrue,
    );
    expect(
      B31ClientApi.isInQuietHoursLocal(localMinutes: 12 * 60, prefs: quietPrefs),
      isFalse,
    );
    expect(
      B31ClientApi.isInQuietHoursLocal(
        localMinutes: 12 * 60,
        prefs: quietPrefs.copyWith(quietStart: '09:00', quietEnd: '09:00'),
      ),
      isTrue,
    );

    expect(B31ClientApi.validateThreadItems(['Part 1', 'Part 2']).length, 2);
    expect(() => B31ClientApi.validateThreadItems(const []), throwsArgumentError);
    expect(() => B31ClientApi.validateListName('a' * 65), throwsArgumentError);
    expect(
      () => B31ClientApi.validateListDescription('b' * 257),
      throwsArgumentError,
    );
    expect(B31ClientApi.validateExportFormat('zip'), 'zip');
    expect(
      () => B31ClientApi.validateExportFormat('csv'),
      throwsArgumentError,
    );

    expect(
      B31ClientApi.isConflictError(
        ApiException(code: 40901, statusCode: 409, message: 'conflict'),
      ),
      isTrue,
    );
    expect(
      B31ClientApi.isExpiredError(
        ApiException(code: 41001, statusCode: 410, message: 'gone'),
      ),
      isTrue,
    );
  });

  test('zh and en AppLocalizations contain all B3.1 keys', () {
    final zh = AppLocalizations(const Locale('zh'));
    final en = AppLocalizations(const Locale('en'));
    const keys = [
      'b31.common.unavailable',
      'b31.section.title',
      'b31.push.title',
      'b31.push.channel_push',
      'b31.push.quiet_hours',
      'b31.push.quiet_start',
      'b31.push.quiet_end',
      'b31.push.timezone',
      'b31.push.subscriptions',
      'b31.push.browser_hint',
      'b31.push.remove',
      'b31.push.unknown_provider',
      'b31.push.session_changed',
      'b31.lists.title',
      'b31.lists.name_label',
      'b31.lists.private',
      'b31.lists.public',
      'b31.lists.create',
      'b31.lists.member_id',
      'b31.lists.add_member',
      'b31.thread.compose_action',
      'b31.thread.compose_title',
      'b31.thread.view_action',
      'b31.thread.view_title',
      'b31.thread.followers',
      'b31.thread.publish',
      'b31.exports.title',
      'b31.exports.start',
      'b31.exports.download',
      'b31.exports.conflict',
      'b31.exports.expired',
    ];
    for (final key in keys) {
      expect(zh.t(key), isNot(key));
      expect(en.t(key), isNot(key));
    }
  });

  test('only an explicit receipt for the requested registration confirms deletion', () {
    const id = 'sub-2';
    expect(
      B31ClientApi.confirmsPushDeletion({'deleted': true, 'id': id}, id),
      isTrue,
    );
    for (final value in <Object?>[
      null,
      'ok',
      {'id': id},
      {'deleted': 'true', 'id': id},
      {'deleted': false, 'id': id},
      {'deleted': true, 'id': 'sub-1'},
    ]) {
      expect(B31ClientApi.confirmsPushDeletion(value, id), isFalse);
    }
  });

  testWidgets('browser registrations hide secrets and clear on account change', (
    tester,
  ) async {
    final store = _StubTokenStore();
    final fakeApi = _FakeB31Api();
    for (final provider in ['one', 'two']) {
      await fakeApi.upsertPushSubscription(
        endpoint: 'https://$provider.nekotribe.example/sub/private-token',
        p256dh: _sampleP256dh(),
        auth: _sampleAuth(),
      );
    }
    await tester.pumpWidget(
      _wrapWithLocale(const B31PushAndPrefsSheet(), [
        b31ClientApiProvider.overrideWithValue(fakeApi),
        tokenStoreProvider.overrideWithValue(store),
      ]),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('b31-pref-quietHoursEnabled')));
    await tester.pumpAndSettle();
    expect(fakeApi.prefs.quietHoursEnabled, isTrue);

    final remove = find.byKey(const Key('b31-push-remove-sub-2'));
    await tester.scrollUntilVisible(
      remove,
      120,
      scrollable: find
          .descendant(
            of: find.byType(ListView),
            matching: find.byType(Scrollable),
          )
          .first,
    );
    await tester.pumpAndSettle();
    expect(find.text('two.nekotribe.example'), findsOneWidget);
    expect(find.textContaining('private-token'), findsNothing);
    for (final field in ['endpoint', 'p256dh', 'auth', 'register']) {
      expect(find.byKey(Key('b31-push-$field')), findsNothing);
    }
    await tester.tap(remove);
    await tester.pumpAndSettle();
    expect(fakeApi.subs.single.id, 'sub-1');
    expect(find.text('two.nekotribe.example'), findsNothing);
    expect(find.text('one.nekotribe.example'), findsOneWidget);

    store.beginSessionChange();
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b31-push-expired')), findsOneWidget);
    expect(find.text('one.nekotribe.example'), findsNothing);
    expect(find.byKey(const Key('b31-pref-quietHoursEnabled')), findsNothing);
  });

  testWidgets('B31ListsSheet creates list and loads member timeline', (
    tester,
  ) async {
    final fakeApi = _FakeB31Api();

    await tester.pumpWidget(
      _wrapWithLocale(
        const B31ListsSheet(),
        [b31ClientApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('b31-list-name-input')),
      'Core Devs',
    );
    await tester.tap(find.byKey(const Key('b31-list-create')));
    await tester.pumpAndSettle();
    expect(find.text('Core Devs'), findsOneWidget);
    await tester.tap(find.text('Core Devs'));
    await tester.pumpAndSettle();
    expect(find.text('List timeline post #71'), findsOneWidget);
  });

  testWidgets('B31PostThreadComposerSheet and ViewerSheet publish and display ordered posts', (
    tester,
  ) async {
    final fakeApi = _FakeB31Api();

    await tester.pumpWidget(
      _wrapWithLocale(
        const B31PostThreadComposerSheet(),
        [b31ClientApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('b31-thread-add-slot')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('b31-thread-slot-0')), 'First');
    await tester.enterText(find.byKey(const Key('b31-thread-slot-1')), 'Second');
    await tester.tap(find.byKey(const Key('b31-thread-publish')));
    await tester.pumpAndSettle();
    expect(fakeApi.lastCreatedThreadItems, ['First', 'Second']);

    await tester.pumpWidget(
      _wrapWithLocale(
        const B31PostThreadViewerSheet(postId: 100),
        [b31ClientApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Ordered thread entry 1'), findsOneWidget);
  });

  testWidgets('B31AccountExportsSheet handles create, download, 409 conflict, and 410 expired', (
    tester,
  ) async {
    final fakeApi = _FakeB31Api()
      ..nextExportError = ApiException(
        code: 40901,
        statusCode: 409,
        message: 'active conflict',
      );

    await tester.pumpWidget(
      _wrapWithLocale(
        const B31AccountExportsSheet(),
        [b31ClientApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('b31-export-start')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b31-export-banner')), findsOneWidget);

    fakeApi.nextExportError = null;
    await tester.tap(find.byKey(const Key('b31-export-start')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b31-export-download')), findsOneWidget);

    fakeApi.nextDownloadError = ApiException(
      code: 41001,
      statusCode: 410,
      message: 'expired',
    );
    await tester.tap(find.byKey(const Key('b31-export-download')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b31-export-banner')), findsOneWidget);
  });
}
