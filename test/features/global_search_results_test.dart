import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/features/search/data/global_search_api.dart';
import 'package:nekotribe/features/search/domain/global_search_page.dart';
import 'package:nekotribe/features/search/presentation/global_search_results.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/widgets/status_views.dart';

const _cursor = 'eyJvcGFxdWUiOjF9.Xyz_-';
const _query = '猫%_\\';
const _label = '🐈Cat猫CAT';

Map<String, Object?> _hit(String id, String label) => {
  'id': id,
  'label': label,
  'highlights': [
    if (label == _label) ...[
      {'start': 1, 'end': 4},
      {'start': 5, 'end': 8},
    ],
  ],
};

Map<String, Object?> _page({
  String? cursor,
  bool empty = false,
  bool next = false,
}) => {
  'code': 200,
  'message': 'OK',
  'data': {
    'sections': {
      'posts': [
        if (!empty) next ? _hit('3', 'Cat now visible') : _hit('2', _label),
      ],
      'users': [if (next) _hit('2', 'Cat account')],
      'groups': [if (next) _hit('7', 'Cat group')],
      'tags': [if (next) _hit('cat', 'cat')],
    },
    'counts': {
      for (final section in SearchSection.values) section.name: empty ? 0 : 1,
    },
  },
  'meta': {'limit': 20, 'next_cursor': cursor},
};

class _Store extends TokenStore {
  @override
  Future<TokenPair?> read() async => null;

  @override
  Future<String> deviceFingerprint() async => 'fixture';
}

typedef _Reply = ({int status, Object? body});

class _Fixture {
  _Fixture(this.reply) {
    final dio = Dio();
    client = ApiClient(
      config: const AppConfig(
        apiBaseUrl: 'https://example.test',
        wsBaseUrl: 'wss://example.test',
        storageBaseUrl: 'https://example.test',
      ),
      tokenStore: store,
      dio: dio,
    );
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          calls.add(options);
          final response = await reply(options);
          handler.resolve(
            Response<Object?>(
              requestOptions: options,
              statusCode: response.status,
              data: response.body,
            ),
          );
        },
      ),
    );
  }

  final Future<_Reply> Function(RequestOptions) reply;
  final calls = <RequestOptions>[];
  final store = _Store();
  late final ApiClient client;

  Widget screen() => _screen(store, GlobalSearchApi(client));
}

class _PendingSearch implements GlobalSearchApi {
  _PendingSearch({required this.firstPage});
  final GlobalSearchPage? firstPage;
  final response = Completer<GlobalSearchPage>();
  final requests = <(String, String?)>[];

  @override
  Future<GlobalSearchPage> search(String query, {String? cursor}) {
    requests.add((query, cursor));
    if (cursor == null && firstPage != null) return Future.value(firstPage!);
    return response.future;
  }

  @override
  Future<List<String>> getSearchHistory({int limit = 6}) async => const [];

  @override
  Future<void> deleteSearchHistory({String? query, bool clear = false}) async {}

  @override
  Future<List<String>> getSuggestions(String query, {int limit = 6}) async =>
      const [];

  @override
  Future<List<({String term, int count})>> getTrending({
    String window = '24h',
    int limit = 6,
  }) async => const [];
}

Widget _screen(TokenStore store, GlobalSearchApi api) => ProviderScope(
  overrides: [
    tokenStoreProvider.overrideWithValue(store),
    globalSearchApiProvider.overrideWithValue(api),
  ],
  child: const MaterialApp(
    locale: Locale('en'),
    supportedLocales: AppLocalizations.supported,
    localizationsDelegates: [
      AppLocalizationsDelegate(),
      GlobalMaterialLocalizations.delegate,
      GlobalWidgetsLocalizations.delegate,
      GlobalCupertinoLocalizations.delegate,
    ],
    home: GlobalSearchResults(query: _query),
  ),
);

void main() {
  test(
    'adapter preserves literal input, cursor and scalar highlight boundaries',
    () async {
      final fixture = _Fixture(
        (_) async => (status: 200, body: _page(cursor: _cursor)),
      );
      addTearDown(fixture.client.dispose);
      final api = GlobalSearchApi(fixture.client);
      final page = await api.search(_query);
      await api.search(_query, cursor: page.nextCursor);
      expect(fixture.calls.first.path, '/api/v2/search');
      expect(fixture.calls.first.method, 'GET');
      expect(fixture.calls.first.queryParameters, {
        'q': _query,
        'type': 'all',
        'limit': 20,
      });
      expect(fixture.calls.last.queryParameters, {
        'q': _query,
        'type': 'all',
        'limit': 20,
        'cursor': _cursor,
      });
      expect(fixture.calls.first.headers.containsKey('Authorization'), isFalse);
      expect(page.sections[SearchSection.posts]!.single.parts, [
        (text: '🐈', matched: false),
        (text: 'Cat', matched: true),
        (text: '猫', matched: false),
        (text: 'CAT', matched: true),
      ]);
      final invalid = _page()..['meta'] = {'limit': 20};
      expect(
        () => GlobalSearchPage.fromEnvelope(invalid, limit: 20),
        throwsFormatException,
      );
    },
  );

  testWidgets(
    'continuation hides prior hits and retries with the same opaque cursor',
    (tester) async {
      var remainingFailures = 1;
      final fixture = _Fixture((options) async {
        if (!options.queryParameters.containsKey('cursor')) {
          return (status: 200, body: _page(cursor: _cursor));
        }
        if (remainingFailures-- > 0) {
          return (
            status: 503,
            body: {'code': 50301, 'message': 'Unavailable', 'data': null},
          );
        }
        return (status: 200, body: _page(next: true));
      });
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      expect(find.text(_label, findRichText: true), findsOneWidget);
      await tester.tap(find.text('Next page'));
      await tester.pumpAndSettle();
      expect(find.byType(ErrorView), findsOneWidget);
      expect(find.text(_label, findRichText: true), findsNothing);
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.text('Posts (1)'), findsOneWidget);
      expect(find.text(_label, findRichText: true), findsNothing);
      for (final label in [
        'Cat now visible',
        'Cat account',
        'Cat group',
        'cat',
      ]) {
        final tile = find.text(label, findRichText: true);
        await tester.scrollUntilVisible(
          tile,
          120,
          scrollable: find.byType(Scrollable).first,
        );
        expect(tile, findsOneWidget);
      }
      expect(fixture.calls.map((c) => c.queryParameters['cursor']), [
        null,
        _cursor,
        _cursor,
      ]);
      expect(find.text('Next page'), findsNothing);
    },
  );

  testWidgets(
    'a continuation with zero visible results clears the first page',
    (tester) async {
      final fixture = _Fixture(
        (options) async => (
          status: 200,
          body: options.queryParameters.containsKey('cursor')
              ? _page(empty: true)
              : _page(cursor: _cursor),
        ),
      );
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      expect(find.text(_label, findRichText: true), findsOneWidget);
      await tester.tap(find.text('Next page'));
      await tester.pumpAndSettle();
      expect(find.text(_label, findRichText: true), findsNothing);
      expect(find.text('No results found'), findsOneWidget);
      expect(find.text('Next page'), findsNothing);
    },
  );

  testWidgets('first-page retry transitions from error to empty', (
    tester,
  ) async {
    var retry = false;
    final fixture = _Fixture(
      (_) async => retry
          ? (status: 200, body: _page(empty: true))
          : (
              status: 503,
              body: {'code': 50301, 'message': 'Unavailable', 'data': null},
            ),
    );
    await tester.pumpWidget(fixture.screen());
    await tester.pumpAndSettle();
    expect(find.byType(ErrorView), findsOneWidget);
    retry = true;
    await tester.tap(find.text('Retry'));
    await tester.pumpAndSettle();
    expect(find.text('No results found'), findsOneWidget);
  });

  for (final continuation in [false, true]) {
    testWidgets(
      'a changed viewer discards a late ${continuation ? 'continuation' : 'first page'}',
      (tester) async {
        final api = _PendingSearch(
          firstPage: continuation
              ? GlobalSearchPage.fromEnvelope(_page(cursor: _cursor), limit: 20)
              : null,
        );
        final store = _Store();
        await tester.pumpWidget(_screen(store, api));
        // MaterialApp's asynchronous localization delegate builds the route on
        // the next frame. The controlled search stays pending across this pump.
        await tester.pump();
        if (continuation) {
          await tester.pumpAndSettle();
          await tester.tap(find.text('Next page'));
          await tester.pump();
          expect(find.text(_label, findRichText: true), findsNothing);
        }
        expect(find.byType(LoadingView), findsOneWidget);
        final expected = [(_query, null), if (continuation) (_query, _cursor)];
        expect(api.requests, expected);
        store.beginSessionChange();
        api.response.complete(
          GlobalSearchPage.fromEnvelope(_page(), limit: 20),
        );
        await tester.pumpAndSettle();
        expect(find.text(_label, findRichText: true), findsNothing);
        expect(find.text(_query), findsNothing);
        expect(
          find.text('Your session changed. Go back to start a new search.'),
          findsOneWidget,
        );
        expect(api.requests, expected);
      },
    );
  }
}
