import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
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
import 'package:nekotribe/features/media/presentation/attachment_save.dart';
import 'package:nekotribe/features/users/domain/user_models.dart';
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

  Map<String, dynamic> lastPreferencePatch = {};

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
  int? lastReadMember;
  int? addedMember;
  String? listCursor;
  Object? nextExportError;
  Object? nextDownloadError;
  B31ExportDownload? artifact;
  int downloads = 0;
  CancelToken? downloadToken;
  Completer<void>? delayDownload;
  B31ExportJob? currentExport;
  final statusRequests = <String>[];
  Completer<void>? delayStatus;

  @override
  Future<B31ExportJob> getAccountExportStatus(
    String id, {
    CancelToken? cancelToken,
  }) async {
    statusRequests.add(id);
    await delayStatus?.future;
    final job = currentExport;
    if (job == null) {
      throw ApiException(code: 40401, statusCode: 404, message: 'missing');
    }
    return job;
  }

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
    lastPreferencePatch = Map.of(patch);
    prefs = prefs.copyWith(
      mentions: patch['mentions'] as bool?,
      replies: patch['replies'] as bool?,
      likes: patch['likes'] as bool?,
      follows: patch['follows'] as bool?,
      directMessages: patch['directMessages'] as bool?,
      groupEvents: patch['groupEvents'] as bool?,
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
    final url = B31ClientApi.validatePushEndpoint(endpoint);
    final created = B31PushSubscription(
      id: 'sub-${subs.length + 1}',
      userId: 1,
      endpoint: Uri.parse(url).origin,
      endpointHash: sha256.convert(utf8.encode(url)).toString(),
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
    addedMember = userId;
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
  Future<B31TimelinePage> getUserListTimeline(
    int listId, {
    String? cursor,
    CancelToken? cancelToken,
  }) async {
    listCursor = cursor;
    return B31TimelinePage(
      nextCursor: cursor == null ? 'next-page' : null,
      items: [
        B31ThreadPost(
          id: 71,
          authorId: 1,
          source: cursor == null ? B31PostSource.thread : B31PostSource.post,
          threadId: 9,
          threadPosition: 1,
          content: cursor == null ? 'List timeline post #71' : 'Regular post #71',
          visibility: 'public',
          createdAt: '2026-02-01T00:02:00Z',
        ),
      ],
    );
  }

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
  }) async {
    lastReadMember = postId;
    return B31PostThread(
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
  }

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
      artifactBytes: artifact?.bytes.length ?? 11,
    );
    return currentExport!;
  }

  @override
  Future<B31ExportDownload> downloadAccountExport(
    String id, {
    CancelToken? cancelToken,
  }) async {
    downloads++;
    downloadToken = cancelToken;
    if (delayDownload != null) await delayDownload!.future;
    if (nextDownloadError != null) throw nextDownloadError!;
    if (artifact != null) return artifact!;
    return B31ExportDownload(
      contentType: 'application/json; charset=utf-8',
      bytes: Uint8List.fromList(utf8.encode('{"ok":true}')),
    );
  }
}

class _SaveTarget {
  AttachmentSaveResult result = AttachmentSaveResult.saved;
  bool failWrite = false;
  bool useParts = false;
  String? file;
  Uint8List? written;

  Future<AttachmentSaveResult> save(
    String fileName, {
    required Future<Uint8List> Function() readBytes,
    required Stream<Uint8List> Function() readParts,
    required bool Function() isCurrent,
  }) async {
    if (result == AttachmentSaveResult.cancelled) return result;
    final bytes = useParts ? await readParts().single : await readBytes();
    if (!isCurrent()) return AttachmentSaveResult.cancelled;
    if (failWrite) throw StateError('Disk full');
    file = fileName;
    written = bytes;
    return result;
  }
}

Widget _wrapWithLocale(
  Widget child,
  List<Override> overrides, {
  Locale locale = const Locale('en'),
}) {
  return ProviderScope(
    overrides: overrides,
    child: MaterialApp(
      theme: AppTheme.light(),
      localizationsDelegates: const [
        AppLocalizationsDelegate(),
        ...GlobalMaterialLocalizations.delegates,
      ],
      supportedLocales: const [Locale('en'), Locale('zh')],
      locale: locale,
      home: Scaffold(body: child),
    ),
  );
}

void main() {
  test('timeline identifies mixed sources and validates the next boundary', () {
    final post = <String, Object>{
      'id': 42, 'source': 'post', 'authorId': 8, 'threadId': 42, 'threadPosition': 1,
      'content': 'text', 'visibility': 'public', 'createdAt': '2026-02-01T00:00:00Z',
    };
    final thread = {...post, 'source': 'thread', 'threadId': 9};
    B31TimelinePage parse(List<Object> items, [String? next, String? cursor]) =>
        B31TimelinePage.decode({'items': items, 'nextCursor': next}, 7, cursor);
    final page = parse([thread, post]);
    expect(page.items.first.source, B31PostSource.thread);
    expect(page.items.last.source, B31PostSource.post);
    expect(page.appendTo([page.items.first]), hasLength(2));
    final legacy = B31TimelinePage.decode([thread], 7, null);
    expect(legacy.items.single.source, B31PostSource.unknown);
    expect(() => parse([post, post]), throwsFormatException);
    expect(() => parse([{...post, 'source': 'bad'}]), throwsFormatException);
    expect(() => parse([{...thread, 'id': 0}]), throwsFormatException);
    const key = 'v1.7.2026122801020312345678910000000000000000042';
    final full = List.generate(50, (i) => {...post, 'id': 91 - i});
    expect(parse(full, key).nextCursor, key);
    expect(() => parse(full, key, key), throwsFormatException);
    expect(() => parse([post], key), throwsFormatException);
    expect(() => parse(full, key.replaceFirst('v1.7.', 'v1.8.')), throwsFormatException);
    expect(() => B31TimelinePage.decode([thread], 7, key), throwsFormatException);
  });

  test('Thread identity rejects missing members, mixed authors and reordered posts', () {
    B31ThreadPost member(int id, int position, {int author = 1}) => B31ThreadPost(
      id: id,
      threadId: 9,
      authorId: author,
      threadPosition: position,
      content: 'Item',
      visibility: 'public',
      createdAt: '2026-02-01T00:00:00Z',
    );
    final first = member(100, 1);
    final second = member(101, 2);
    final created = B31PostThread(threadId: 9, posts: [first, second]);
    final anchor = created.createdAnchor;
    expect(anchor, (id: 100, threadId: 9, authorId: 1));
    expect(created.matchesAnchor(anchor), isTrue);
    expect(created.matchesAnchor((id: 100, threadId: 8, authorId: 1)), isFalse);
    for (final posts in <List<B31ThreadPost>>[
      [], [first, first], [second], [second, first], [member(100, 1, author: 2)],
    ]) {
      expect(B31PostThread(threadId: 9, posts: posts).matchesAnchor(anchor), isFalse);
    }
    final filtered = B31PostThread(threadId: 9, posts: [second]);
    expect(filtered.matchesAnchor((id: 101, threadId: 9, authorId: 1)), isTrue);
    expect(() => filtered.createdAnchor, throwsFormatException);
  });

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
      'b31.push.categories',
      'b31.push.scope',
      'b31.push.mentions',
      'b31.push.replies',
      'b31.push.likes',
      'b31.push.follows',
      'b31.push.directMessages',
      'b31.push.groupEvents',
      'b31.push.quiet_hours',
      'b31.push.quiet_start',
      'b31.push.quiet_end',
      'b31.push.timezone',
      'b31.push.subscriptions',
      'b31.push.browser_hint',
      'b31.push.remove',
      'b31.push.unknown_provider',
      'b31.push.session_changed',
      'b31.push.native.registering',
      'b31.push.native.registered',
      'b31.push.native.denied',
      'b31.push.native.unsupported',
      'b31.push.native.failed',
      'b31.push.native.fcm',
      'b31.push.native.apns',
      'b31.lists.title',
      'b31.lists.name_label',
      'b31.lists.private',
      'b31.lists.public',
      'b31.lists.create',
      'b31.lists.search_hint',
      'b31.lists.no_results',
      'b31.lists.search_failed',
      'b31.lists.remove_member',
      'b31.lists.empty_timeline',
      'b31.lists.open_post',
      'b31.lists.add_member',
      'b31.thread.compose_action',
      'b31.thread.compose_title',
      'b31.thread.view_action',
      'b31.thread.view_title',
      'b31.thread.followers',
      'b31.thread.publish',
      'b31.exports.title',
      'b31.exports.start',
      'b31.exports.status.failed',
      'b31.exports.again',
      'b31.exports.failed_at',
      'b31.exports.failure',
      'b31.exports.download',
      'b31.exports.conflict',
      'b31.exports.expired',
      'b31.exports.refresh_failed',
      'b31.exports.save_failed',
      'b31.exports.saved',
      'b31.exports.requested',
      'b31.exports.cancelled',
    ];
    for (final key in keys) {
      expect(zh.t(key), isNot(key));
      expect(en.t(key), isNot(key));
    }
  });

  test('Web POST verifies the complete canonical URL hash, not just the origin', () async {
    const origin = 'https://push.example.com';
    const canonical = '$origin/send/device?target=1';
    final client = ApiClient(config: _testConfig, tokenStore: _StubTokenStore());
    addTearDown(client.dispose);
    final api = B31ClientApi(client);
    final requests = <RequestOptions>[];
    var hash = sha256.convert(utf8.encode(canonical)).toString();
    client.raw.interceptors.add(InterceptorsWrapper(
      onRequest: (options, handler) {
        requests.add(options);
        handler.resolve(Response(
          requestOptions: options,
          statusCode: 200,
          data: {
            'code': 200,
            'data': {
              'id': 'web-1',
              'userId': 1,
              'platform': 'web_push',
              'endpoint': origin,
              'endpointHash': hash,
              'userAgent': '',
              'createdAt': '2026-02-01T00:00:00Z',
              'updatedAt': '2026-02-01T00:00:00Z',
            },
          },
        ));
      },
    ));
    Future<B31PushSubscription> register() => api.upsertPushSubscription(
      endpoint: 'https://PUSH.example.com.:443/send/device?target=1#ignored',
      p256dh: _sampleP256dh(),
      auth: _sampleAuth(),
    );
    final row = await register();
    expect(requests.single.data['endpoint'], canonical);
    expect(requests.single.data.containsKey('deviceToken'), isFalse);
    expect(row.endpoint, origin);
    expect(row.endpointHash, hash);
    expect(row.hasDeviceToken, isNull);
    hash = sha256.convert(utf8.encode('$origin/send/device?target=2')).toString();
    await expectLater(register(), throwsFormatException);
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

  testWidgets('category switches patch one field and keep quiet edits', (
    tester,
  ) async {
    final api = _FakeB31Api();
    await tester.pumpWidget(
      _wrapWithLocale(const B31PushAndPrefsSheet(), [
        b31ClientApiProvider.overrideWithValue(api),
        tokenStoreProvider.overrideWithValue(_StubTokenStore()),
      ]),
    );
    await tester.pumpAndSettle();
    final start = find.byKey(const Key('b31-quiet-start'));
    await tester.enterText(start, '21:15');
    tester.testTextInput.hide();
    final categories = find.byKey(const Key('b31-alert-categories'));
    await tester.ensureVisible(categories);
    await tester.pumpAndSettle();
    await tester.tap(categories);
    await tester.pumpAndSettle();
    for (final field in const [
      'mentions',
      'replies',
      'likes',
      'follows',
      'directMessages',
      'groupEvents',
    ]) {
      final tile = find.byKey(Key('b31-pref-$field'));
      await tester.ensureVisible(tile);
      await tester.pumpAndSettle();
      await tester.tap(tile);
      await tester.pumpAndSettle();
      expect(api.lastPreferencePatch, {field: false});
      expect(tester.widget<SwitchListTile>(tile).value, isFalse);
    }
    expect(api.prefs.pushEnabled, isTrue);
    expect(api.prefs.quietStart, '22:00');
    await tester.drag(find.byType(ListView), const Offset(0, 800));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(start).controller!.text, '21:15');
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
    expect(find.byKey(const ValueKey('b31-thread-71')), findsOneWidget);
    final more = find.byKey(const Key('b31-list-more'));
    final list = find.descendant(
      of: find.byType(B31ListsSheet), matching: find.byType(ListView),
    );
    final scrollable = find.descendant(
      of: list, matching: find.byType(Scrollable),
    ).first;
    await tester.scrollUntilVisible(more, 120, scrollable: scrollable);
    await tester.pumpAndSettle();
    await tester.tap(more);
    await tester.pumpAndSettle();
    expect(fakeApi.listCursor, 'next-page');
    await tester.scrollUntilVisible(
      find.text('Regular post #71'), 100, scrollable: scrollable,
    );
    await tester.pumpAndSettle();
    expect(find.text('Regular post #71'), findsOneWidget);
    expect(find.text('List timeline post #71'), findsOneWidget);
    expect(more, findsNothing);
    final container = ProviderScope.containerOf(
      tester.element(find.byType(B31ListsSheet)), listen: false,
    );
    container.read(tokenStoreProvider).beginSessionChange();
    await tester.pumpAndSettle();
    expect(find.text('List timeline post #71'), findsNothing);
    expect(find.text('Regular post #71'), findsNothing);
    expect(find.text('Core Devs'), findsNothing);
  });

  testWidgets('profile candidate adds the selected account without a numeric input', (tester) async {
    final api = _FakeB31Api();
    await api.createUserList(name: 'Team');
    final person = V2PublicUser.fromJson({
      'user_id': 13, 'username': 'alice', 'display_name': 'Alice',
    });
    await tester.pumpWidget(_wrapWithLocale(
      B31ListsSheet(candidate: person),
      [b31ClientApiProvider.overrideWithValue(api)],
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Team'));
    await tester.pumpAndSettle();
    expect(find.text('@alice'), findsOneWidget);
    expect(find.byKey(const Key('b31-list-member-input')), findsNothing);
    final add = find.byKey(const ValueKey('b31-list-add-13'));
    await tester.ensureVisible(add);
    await tester.tap(add);
    await tester.pumpAndSettle();
    expect(api.addedMember, 13);
    expect(api.lists.single.memberCount, 1);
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

    expect(fakeApi.lastReadMember, 100);
    expect(find.text('Ordered thread entry 1'), findsOneWidget);
    final container = ProviderScope.containerOf(
      tester.element(find.byType(B31PostThreadComposerSheet)),
      listen: false,
    );
    container.read(tokenStoreProvider).beginSessionChange();
    await tester.pumpAndSettle();
    expect(find.text('Ordered thread entry 1'), findsNothing);
  });

  Future<void> tapExport(WidgetTester tester, String action) async {
    await tester.tap(find.byKey(Key('b31-export-$action')));
    await tester.pumpAndSettle();
  }

  Future<void> openExport(
    WidgetTester tester,
    B31ClientApi api,
    _SaveTarget target, {
    TokenStore? store,
    Locale locale = const Locale('en'),
  }) async {
    await tester.pumpWidget(
      _wrapWithLocale(B31AccountExportsSheet(save: target.save), [
        b31ClientApiProvider.overrideWithValue(api),
        if (store != null) tokenStoreProvider.overrideWithValue(store),
      ], locale: locale),
    );
    await tester.pumpAndSettle();
  }

  B31ExportJob recoveredJob({bool ready = false, int user = 1}) => B31ExportJob(
    id: 'q1-test',
    userId: user,
    format: 'zip',
    status: ready ? 'ready' : 'pending',
    createdAt: '2026-02-01T00:00:00Z',
    expiresAt: '2026-02-02T00:00:00Z',
    artifactBytes: ready ? 42 : null,
  );

  const failedExport = {
    'id': 'q1-test',
    'userId': 1,
    'format': 'zip',
    'status': 'failed',
    'errorCode': 'EXPORT_FAILED',
    'failedAt': '2026-02-01T00:15:00Z',
    'createdAt': '2026-02-01T00:00:00Z',
    'expiresAt': '2026-02-02T00:00:00Z',
  };

  test('decodes failed export metadata and accepts missing or null fields', () {
    final job = B31ExportJob.fromJson(failedExport);
    expect(job.status, 'failed');
    expect(job.errorCode, 'EXPORT_FAILED');
    expect(job.failedAt, DateTime.utc(2026, 2, 1, 0, 15));
    expect(job.artifactBytes, isNull);
    for (final json in [
      {'status': 'failed'},
      {...failedExport, 'status': 'pending'},
      {...failedExport, 'status': 'expired'},
      {...failedExport, 'errorCode': null, 'failedAt': null},
    ]) {
      final parsed = B31ExportJob.fromJson(json);
      expect(parsed.errorCode, isNull);
      expect(parsed.failedAt, isNull);
    }
  });

  test('only accepts the public failure code and valid UTC timestamps', () {
    for (final code in ['export_failed', 'EXPORT_FAILED ', 'UNKNOWN', '', 42]) {
      final job = B31ExportJob.fromJson({
        ...failedExport,
        'errorCode': code,
        'failedAt': '2026-02-01T00:15:00.123456789Z',
      });
      expect(job.errorCode, isNull);
      expect(job.failedAt, DateTime.utc(2026, 2, 1, 0, 15, 0, 123, 456));
    }
    for (final value in [
      '2026-02-30T00:15:00Z',
      '2026-02-01T00:15:00',
      '2026-02-01T00:15:00+08:00',
      '2026-02-01T00:15:00.1234567890Z',
    ]) {
      final job = B31ExportJob.fromJson({...failedExport, 'failedAt': value});
      expect(job.failedAt, isNull);
      expect(job.errorCode, 'EXPORT_FAILED');
    }
  });

  testWidgets('Export again posts the recovered format and tracks the new job', (
    tester,
  ) async {
    final store = _StubTokenStore();
    final client = ApiClient(config: _testConfig, tokenStore: store);
    addTearDown(client.dispose);
    final requests = <RequestOptions>[];
    client.raw.interceptors.add(InterceptorsWrapper(
      onRequest: (options, handler) {
        requests.add(options);
        final data = options.path.endsWith('/latest')
            ? failedExport
            : {
                'id': 'new-job',
                'userId': 1,
                'format': 'zip',
                'status': options.method == 'POST' ? 'pending' : 'running',
              };
        handler.resolve(Response(
          requestOptions: options,
          statusCode: 200,
          data: {'code': 0, 'message': 'OK', 'data': data},
        ));
      },
    ));
    await openExport(tester, B31ClientApi(client), _SaveTarget(), store: store);
    await tapExport(tester, 'recover');
    expect(find.text('ZIP · Export failed'), findsOneWidget);
    expect(
      find.text("We couldn't create your archive. You can start a new export now."),
      findsOneWidget,
    );
    expect(find.textContaining('Failed at '), findsOneWidget);
    expect(find.textContaining('EXPORT_FAILED'), findsNothing);
    expect(find.text(failedExport['expiresAt'] as String), findsNothing);
    expect(find.byKey(const Key('b31-export-download')), findsNothing);

    await tester.tap(find.text('Export again'));
    await tester.pumpAndSettle();
    expect(find.text('ZIP · Queued'), findsOneWidget);
    expect(find.text('Export again'), findsNothing);
    expect(find.textContaining('Failed at '), findsNothing);
    await tapExport(tester, 'refresh');
    expect(find.text('ZIP · Generating'), findsOneWidget);
    expect(requests.map((r) => '${r.method} ${r.path}'), [
      'GET /api/v2/account/exports/latest',
      'POST /api/v2/account/exports',
      'GET /api/v2/account/exports/new-job',
    ]);
    expect(requests[1].data, {'format': 'zip'});
  });

  testWidgets('unknown failure details and invalid timestamps stay private', (
    tester,
  ) async {
    final api = _FakeB31Api()..currentExport = recoveredJob();
    await openExport(tester, api, _SaveTarget(), locale: const Locale('zh'));
    await tapExport(tester, 'recover');
    for (final code in ['internal: /private/archive', '', null]) {
      api.currentExport = B31ExportJob.fromJson({
        ...failedExport,
        'errorCode': code,
        'failedAt': 'internal: bad date',
      });
      await tapExport(tester, 'refresh');
      expect(find.text('ZIP · 导出失败'), findsOneWidget);
      expect(find.text('导出文件生成失败，可立即重新导出。'), findsOneWidget);
      expect(find.text('重新导出'), findsOneWidget);
      expect(find.textContaining('internal'), findsNothing);
      expect(find.textContaining('失败时间'), findsNothing);
      expect(find.byKey(const Key('b31-export-download')), findsNothing);
    }
  });

  testWidgets('account change clears failed exports and ignores late failures', (
    tester,
  ) async {
    final store = _StubTokenStore();
    final api = _FakeB31Api()
      ..currentExport = B31ExportJob.fromJson(failedExport);
    await openExport(tester, api, _SaveTarget(), store: store);
    await tapExport(tester, 'recover');
    expect(find.text('Export again'), findsOneWidget);
    api.delayStatus = Completer<void>();
    await tester.tap(find.byKey(const Key('b31-export-refresh')));
    await tester.pump();
    store.beginSessionChange();
    await tester.pump();
    expect(find.text('Export again'), findsNothing);
    api.delayStatus!.complete();
    await tester.pumpAndSettle();
    expect(find.text('ZIP · Export failed'), findsNothing);
    expect(find.textContaining('Failed at '), findsNothing);
    expect(find.text('Export again'), findsNothing);
    expect(find.byKey(const Key('b31-export-refresh')), findsNothing);
  });

  testWidgets('recovers an existing export and refreshes the exact owned job', (
    tester,
  ) async {
    final api = _FakeB31Api();
    await openExport(tester, api, _SaveTarget());
    await tapExport(tester, 'recover');
    expect(find.text('No recent export is available.'), findsOneWidget);
    api.currentExport = recoveredJob();
    await tapExport(tester, 'recover');
    expect(find.text('ZIP · Queued'), findsOneWidget);
    expect(find.byKey(const Key('b31-export-download')), findsNothing);
    api.currentExport = recoveredJob(ready: true, user: 2);
    await tapExport(tester, 'refresh');
    expect(find.byKey(const Key('b31-export-download')), findsNothing);
    api.currentExport = recoveredJob(ready: true);
    await tapExport(tester, 'refresh');
    expect(api.statusRequests, ['latest', 'latest', 'q1-test', 'q1-test']);
    expect(find.byKey(const Key('b31-export-download')), findsOneWidget);
    expect(api.downloads, 0);
  });

  testWidgets('late latest-export replies are discarded on account change', (
    tester,
  ) async {
    final store = _StubTokenStore();
    final api = _FakeB31Api()
      ..currentExport = recoveredJob(ready: true)
      ..delayStatus = Completer<void>();
    await openExport(tester, api, _SaveTarget(), store: store);
    await tester.tap(find.byKey(const Key('b31-export-recover')));
    await tester.pump();
    store.beginSessionChange();
    api.delayStatus!.complete();
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b31-export-download')), findsNothing);
    expect(find.byKey(const Key('b31-export-refresh')), findsNothing);
  });

  for (final (label, suffix, mime) in [
    ('JSON', 'json', 'application/json; charset=utf-8'),
    ('Markdown', 'md', 'text/markdown; charset=utf-8'),
    ('ZIP', 'zip', 'application/zip'),
  ]) {
    testWidgets('B31 delivers the ready $label artifact once', (tester) async {
      final bytes = Uint8List.fromList([1, 2, 3, 4]);
      final api = _FakeB31Api()
        ..artifact = B31ExportDownload(contentType: mime, bytes: bytes);
      final target = _SaveTarget()..useParts = suffix != 'json';
      await openExport(tester, api, target);
      await tester.tap(find.text(label).first);
      await tester.pumpAndSettle();
      await tapExport(tester, 'start');
      await tapExport(tester, 'download');
      expect(target.file, 'nekotribe-export.$suffix');
      expect(target.written, orderedEquals(bytes));
      expect(api.downloads, 1);
      expect(find.text('Export file saved.'), findsOneWidget);
    });
  }

  testWidgets('B31 separates cancel, failed write and browser handoff', (tester) async {
    final api = _FakeB31Api();
    final target = _SaveTarget()..result = AttachmentSaveResult.cancelled;
    await openExport(tester, api, target);
    await tapExport(tester, 'start');
    await tapExport(tester, 'download');
    expect(api.downloads, 0);
    expect(find.text('Save cancelled.'), findsOneWidget);
    target
      ..result = AttachmentSaveResult.saved
      ..failWrite = true;
    await tapExport(tester, 'download');
    expect(find.textContaining('Could not save'), findsOneWidget);
    expect(find.text('Save cancelled.'), findsNothing);
    target
      ..result = AttachmentSaveResult.requested
      ..failWrite = false;
    await tapExport(tester, 'download');
    expect(find.textContaining('Download requested'), findsOneWidget);
    expect(find.text('Export file saved.'), findsNothing);
  });

  testWidgets('B31 rejects empty, truncated and mismatched artifacts', (tester) async {
    final api = _FakeB31Api();
    final target = _SaveTarget();
    await openExport(tester, api, target);
    await tapExport(tester, 'start');
    for (final (type, count) in [
      ('application/json', 0),
      ('application/json', 3),
      ('text/html', 11),
    ]) {
      api.artifact = B31ExportDownload(contentType: type, bytes: Uint8List(count));
      await tapExport(tester, 'download');
      expect(target.written, isNull);
      expect(find.text('Failed to download export archive.'), findsOneWidget);
    }
  });

  testWidgets('B31 invalidates a late response when switching accounts', (tester) async {
    final store = _StubTokenStore();
    final api = _FakeB31Api()..delayDownload = Completer<void>();
    final target = _SaveTarget();
    await openExport(tester, api, target, store: store);
    await tapExport(tester, 'start');
    await tapExport(tester, 'download');
    store.beginSessionChange();
    expect(api.downloadToken!.isCancelled, isTrue);
    api.delayDownload!.complete();
    await tester.pumpAndSettle();
    expect(target.written, isNull);
    expect(find.text('Export file saved.'), findsNothing);
    expect(find.byKey(const Key('b31-export-download')), findsNothing);
    expect(find.byKey(const Key('b31-export-banner')), findsNothing);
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
        B31AccountExportsSheet(save: _SaveTarget().save),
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
    expect(find.textContaining('expired after 24h'), findsOneWidget);
    expect(find.byKey(const Key('b31-export-banner')), findsOneWidget);
  });
}
