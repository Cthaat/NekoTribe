import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_exception.dart';
import 'package:nekotribe/core/network/api_response.dart';
import 'package:nekotribe/features/chat/data/b22_chat_discovery_api.dart';
import 'package:nekotribe/features/chat/data/chat_api.dart';
import 'package:nekotribe/features/chat/domain/chat_models.dart';
import 'package:nekotribe/features/chat/presentation/b22_call_history_sheet.dart';
import 'package:nekotribe/features/chat/presentation/b22_chat_global_search_sheet.dart';
import 'package:nekotribe/features/chat/presentation/b22_chat_thread_sheet.dart';
import 'package:nekotribe/features/chat/presentation/chat_home_screen.dart';
import 'package:nekotribe/features/realtime/data/realtime_service.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';

const _testConfig = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

const _testBundle = AppConfigBundle(defaults: _testConfig, presets: []);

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

class _StubRealtime extends RealtimeService {
  _StubRealtime() : super(config: _testConfig, tokenStore: _StubTokenStore());

  @override
  Future<void> connect() async {}
}

class _StubChatApi extends ChatApi {
  _StubChatApi()
    : super(ApiClient(config: _testConfig, tokenStore: _StubTokenStore()));

  @override
  Future<PagedResult<V2ChatGroup>> listChatGroups({int page = 1}) async =>
      const PagedResult<V2ChatGroup>(
        items: [],
        meta: ApiMeta(page: 1, pageSize: 20, total: 0, hasNext: false),
      );

  @override
  Future<PagedResult<V2DirectConversation>> listConversations({
    int page = 1,
  }) async => const PagedResult<V2DirectConversation>(
    items: [],
    meta: ApiMeta(page: 1, pageSize: 20, total: 0, hasNext: false),
  );
}

class _FakeB22Api extends B22ChatDiscoveryApi {
  _FakeB22Api()
    : super(ApiClient(config: _testConfig, tokenStore: _StubTokenStore()));

  B22GlobalSearchResult? searchResult;
  Object? searchError;
  String? lastSearchQ;
  B22ChatSearchScope? lastSearchScope;

  B22ThreadResult? threadResult;
  Object? threadError;
  String? lastThreadReplyContent;
  int? lastThreadRootId;

  B22OwnCallHistoryResult? callHistoryResult;
  Object? callHistoryError;

  @override
  Future<B22GlobalSearchResult> searchGlobal({
    required String q,
    B22ChatSearchScope scope = B22ChatSearchScope.all,
    int? senderId,
    DateTime? startAt,
    DateTime? endAt,
    int limit = b22DefaultLimit,
    B22GlobalSearchCursor? cursor,
    CancelToken? cancelToken,
  }) async {
    lastSearchQ = q;
    lastSearchScope = scope;
    if (searchError != null) throw searchError!;
    return searchResult ??
        const B22GlobalSearchResult(items: [], hasNext: false, nextBefore: null);
  }

  @override
  Future<B22ThreadResult> listChannelMessageThread({
    required int channelId,
    required int messageId,
    int limit = b22DefaultLimit,
    B22ThreadCursor? cursor,
    CancelToken? cancelToken,
  }) async {
    if (threadError != null) throw threadError!;
    return threadResult!;
  }

  @override
  Future<V2ChatMessage> sendThreadReply({
    required int channelId,
    required int threadRootId,
    required String content,
    List<int> mediaIds = const [],
    CancelToken? cancelToken,
  }) async {
    lastThreadReplyContent = content;
    lastThreadRootId = threadRootId;
    return _sampleMessage(id: 99, content: content);
  }

  @override
  Future<B22OwnCallHistoryResult> listOwnCallHistory({
    int limit = b22DefaultLimit,
    B22OwnCallHistoryCursor? cursor,
    CancelToken? cancelToken,
  }) async {
    if (callHistoryError != null) throw callHistoryError!;
    return callHistoryResult ??
        const B22OwnCallHistoryResult(
          items: [],
          hasNext: false,
          nextBefore: null,
        );
  }
}

V2ChatMessage _sampleMessage({required int id, required String content}) {
  return V2ChatMessage.fromJson({
    'message_id': id,
    'channel_id': 7,
    'group_id': 1,
    'message_type': 'text',
    'content': content,
    'author': {
      'user_id': 1,
      'username': 'alice',
      'display_name': 'Alice',
    },
    'media': const <dynamic>[],
    'reactions': const <dynamic>[],
    'is_pinned': false,
    'is_deleted': false,
    'can_delete': false,
    'can_pin': false,
    'created_at': '2026-02-01T01:02:03.000001Z',
    'updated_at': '2026-02-01T01:02:03.000001Z',
  });
}

void main() {
  test('B2.2 flag defaults to true and OpenAPI helpers validate strictly', () {
    expect(kB22ChatDiscoveryEnabledDefault, isTrue);

    final query = B22ChatDiscoveryApi.buildSearchQuery(
      q: '  neko  ',
      scope: B22ChatSearchScope.direct,
      senderId: 9,
      cursor: const B22GlobalSearchCursor(
        beforeAt: '2026-02-01T01:02:03.000001Z',
        beforeKind: B22ChatSearchKind.direct,
        beforeId: 44,
      ),
    );
    expect(query['q'], 'neko');
    expect(query['scope'], 'direct');
    expect(query['before_kind'], 'direct');

    expect(
      () => B22ChatDiscoveryApi.buildSearchQuery(q: '   '),
      throwsArgumentError,
    );
    expect(
      () => B22ChatDiscoveryApi.buildSearchQuery(q: '中' * 134),
      throwsArgumentError,
    );

    final parsedSearch = B22ChatDiscoveryApi.parseSearchEnvelope({
      'code': 200,
      'message': 'ok',
      'data': [
        {
          'kind': 'channel',
          'message_id': 10,
          'channel_id': 7,
          'conversation_id': null,
          'sender_id': 3,
          'content': 'hello channel',
          'created_at': '2026-02-01T01:02:03.000001Z',
        },
      ],
      'meta': {
        'has_next': false,
        'next_before': null,
      },
    });
    expect(parsedSearch.items.single.channelId, 7);

    expect(
      () => B22ChatDiscoveryApi.parseSearchEnvelope({
        'code': 200,
        'message': 'ok',
        'data': [
          {
            'kind': 'channel',
            'message_id': 10,
            'channel_id': 7,
            'conversation_id': 5,
            'sender_id': 3,
            'content': 'bad xor',
            'created_at': '2026-02-01T01:02:03.000001Z',
          },
        ],
        'meta': {'has_next': false, 'next_before': null},
      }),
      throwsFormatException,
    );

    final calls = B22ChatDiscoveryApi.parseCallHistoryEnvelope({
      'code': 200,
      'message': 'ok',
      'data': [
        {
          'call_id': '123e4567-e89b-42d3-a456-426614174000',
          'conversation_id': 12,
          'peer_id': 88,
          'direction': 'incoming',
          'mode': 'voice',
          'outcome': 'missed',
          'invited_at': '2026-02-01T01:02:03.000Z',
          'answered_at': null,
          'ended_at': '2026-02-01T01:02:45.000Z',
        },
      ],
      'meta': {'has_next': false, 'next_before': null},
    });
    expect(calls.items.single.outcome, B22CallOutcome.missed);
    expect(
      B22ChatDiscoveryApi.isUnavailableError(
        ApiException(code: 40401, statusCode: 404, message: 'disabled'),
      ),
      isTrue,
    );
    expect(
      B22ChatDiscoveryApi.isUnavailableError(
        ApiException(code: 50301, statusCode: 503, message: 'unavailable'),
      ),
      isTrue,
    );
  });

  test('zh and en AppLocalizations contain all B2.2 keys', () {
    final zh = AppLocalizations(const Locale('zh'));
    final en = AppLocalizations(const Locale('en'));
    const keys = [
      'b22.common.unavailable',
      'b22.common.load_more',
      'b22.search.open_action',
      'b22.search.title',
      'b22.search.placeholder',
      'b22.search.submit',
      'b22.search.initial_hint',
      'b22.search.empty',
      'b22.search.non_text_hit',
      'b22.search.validation_empty',
      'b22.search.validation_too_long',
      'b22.search.load_failed',
      'b22.search.jump_notice',
      'b22.search.scope.all',
      'b22.search.scope.channel',
      'b22.search.scope.direct',
      'b22.thread.open_action',
      'b22.thread.title',
      'b22.thread.empty_replies',
      'b22.thread.reply_placeholder',
      'b22.thread.send_reply',
      'b22.thread.load_failed',
      'b22.thread.reply_failed',
      'b22.call_history.open_action',
      'b22.call_history.title',
      'b22.call_history.empty',
      'b22.call_history.load_failed',
      'b22.call_history.direction.incoming',
      'b22.call_history.direction.outgoing',
      'b22.call_history.mode.voice',
      'b22.call_history.mode.video',
      'b22.call_history.outcome.completed',
      'b22.call_history.outcome.declined',
      'b22.call_history.outcome.canceled',
      'b22.call_history.outcome.missed',
      'b22.call_history.outcome.disconnected',
    ];
    for (final key in keys) {
      expect(zh.t(key), isNot(key));
      expect(en.t(key), isNot(key));
    }
  });

  testWidgets('ChatHomeScreen hides B2.2 discovery actions by default', (
    tester,
  ) async {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    expect(container.read(b22ChatDiscoveryEnabledProvider), isTrue);

    final realtime = _StubRealtime();
    addTearDown(realtime.dispose);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          b22ChatDiscoveryEnabledProvider.overrideWithValue(false),
          appConfigBundleProvider.overrideWithValue(_testBundle),
          appConfigInitialProvider.overrideWithValue(_testConfig),
          chatApiProvider.overrideWithValue(_StubChatApi()),
          realtimeServiceProvider.overrideWithValue(realtime),
          tokenStoreProvider.overrideWithValue(_StubTokenStore()),
        ],
        child: MaterialApp(
          theme: AppTheme.light(),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: const [Locale('en'), Locale('zh')],
          locale: const Locale('en'),
          home: const ChatHomeScreen(),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('b22-home-global-search')), findsNothing);
    expect(find.byKey(const Key('b22-home-call-history')), findsNothing);
  });

  testWidgets('B2.2 opt-in sheets query API, submit thread reply, and show 404/503 unavailable', (
    tester,
  ) async {
    final fakeApi = _FakeB22Api()
      ..searchResult = const B22GlobalSearchResult(
        items: [
          B22GlobalSearchHit(
            kind: B22ChatSearchKind.channel,
            messageId: 55,
            conversationId: null,
            channelId: 7,
            senderId: 3,
            content: 'Matched keyword hit',
            createdAt: '2026-02-01T01:02:03.000001Z',
          ),
        ],
        hasNext: false,
        nextBefore: null,
      )
      ..threadResult = B22ThreadResult(
        root: _sampleMessage(id: 10, content: 'Root question'),
        replies: [_sampleMessage(id: 11, content: 'First reply')],
        hasNext: false,
        nextBefore: null,
      )
      ..callHistoryResult = const B22OwnCallHistoryResult(
        items: [
          B22OwnCallHistoryEntry(
            callId: '123e4567-e89b-42d3-a456-426614174000',
            conversationId: 21,
            peerId: 9,
            direction: B22CallDirection.outgoing,
            mode: B22CallMode.video,
            outcome: B22CallOutcome.completed,
            invitedAt: '2026-02-01T01:02:03.000Z',
            answeredAt: '2026-02-01T01:02:05.000Z',
            endedAt: '2026-02-01T01:05:00.000Z',
          ),
        ],
        hasNext: false,
        nextBefore: null,
      );

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          b22ChatDiscoveryEnabledProvider.overrideWithValue(true),
          b22ChatDiscoveryApiProvider.overrideWithValue(fakeApi),
        ],
        child: MaterialApp(
          theme: AppTheme.light(),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: const [Locale('en'), Locale('zh')],
          locale: const Locale('en'),
          home: Scaffold(
            body: Column(
              children: const [
                Expanded(child: B22GlobalSearchSheet()),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byKey(const Key('b22-global-search-input')),
      'Matched',
    );
    await tester.tap(find.byKey(const Key('b22-global-search-submit')));
    await tester.pumpAndSettle();

    expect(fakeApi.lastSearchQ, 'Matched');
    expect(find.text('Matched keyword hit'), findsOneWidget);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          b22ChatDiscoveryEnabledProvider.overrideWithValue(true),
          b22ChatDiscoveryApiProvider.overrideWithValue(fakeApi),
        ],
        child: MaterialApp(
          theme: AppTheme.light(),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: const [Locale('en'), Locale('zh')],
          locale: const Locale('en'),
          home: const Scaffold(
            body: B22ChannelThreadSheet(channelId: 7, rootMessageId: 10),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Root question'), findsOneWidget);
    expect(find.text('First reply'), findsOneWidget);

    await tester.enterText(
      find.byKey(const Key('b22-thread-reply-input')),
      'New thread reply',
    );
    await tester.tap(find.byKey(const Key('b22-thread-reply-send')));
    await tester.pumpAndSettle();

    expect(fakeApi.lastThreadRootId, 10);
    expect(fakeApi.lastThreadReplyContent, 'New thread reply');
    expect(find.text('New thread reply'), findsOneWidget);

    fakeApi.callHistoryError = ApiException(
      code: 40401,
      statusCode: 404,
      message: 'disabled',
    );
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          b22ChatDiscoveryEnabledProvider.overrideWithValue(true),
          b22ChatDiscoveryApiProvider.overrideWithValue(fakeApi),
        ],
        child: MaterialApp(
          theme: AppTheme.light(),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: const [Locale('en'), Locale('zh')],
          locale: const Locale('en'),
          home: const Scaffold(body: B22CallHistorySheet()),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('b22-call-history-error')), findsOneWidget);
  });
}
