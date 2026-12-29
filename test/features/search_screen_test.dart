import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_response.dart';
import 'package:nekotribe/features/auth/data/auth_api.dart';
import 'package:nekotribe/features/auth/data/auth_repository.dart';
import 'package:nekotribe/features/groups/data/groups_api.dart';
import 'package:nekotribe/features/groups/domain/group_models.dart';
import 'package:nekotribe/features/posts/data/posts_api.dart';
import 'package:nekotribe/features/posts/domain/post_models.dart';
import 'package:nekotribe/features/posts/presentation/search_screen.dart';
import 'package:nekotribe/features/search/data/global_search_api.dart';
import 'package:nekotribe/features/search/presentation/global_search_results.dart';
import 'package:nekotribe/features/users/data/users_api.dart';
import 'package:nekotribe/features/users/data/users_repository.dart';
import 'package:nekotribe/features/users/domain/user_models.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/motion/skeleton.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/widgets/status_views.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  const legacy = 'nekotribe.recent_searches';
  String history(int id) =>
      '$legacy.${Uri.encodeComponent(_testConfig.apiBaseUrl)}.$id';
  setUp(() => SharedPreferences.setMockInitialValues({}));

  Future<void> submit(WidgetTester tester, String query) async {
    await tester.enterText(find.byType(TextField), query);
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pump();
  }

  testWidgets(
    'history follows the account, drops legacy data and ignores guests',
    (tester) async {
      SharedPreferences.setMockInitialValues({
        legacy: ['anonymous secret'],
        history(2): ['second account'],
      });
      final fixture = _DiscoveryFixture();
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.containsKey(legacy), isFalse);
      expect(find.text('anonymous secret'), findsNothing);
      expect(find.text('second account'), findsNothing);
      await submit(tester, 'first account');
      await tester.tap(find.byKey(const Key('search-clear-button')));
      await tester.pumpAndSettle();
      expect(find.text('first account'), findsOneWidget);
      expect(prefs.getStringList(history(1)), ['first account']);
      await fixture.store.runSessionChange((_) async {
        fixture.users.id = 2;
      });
      await tester.pumpAndSettle();
      expect(find.text('first account'), findsNothing);
      expect(find.text('second account'), findsOneWidget);
      await tester.tap(find.text('清除'));
      await tester.pumpAndSettle();
      expect(prefs.containsKey(history(2)), isFalse);
      expect(prefs.getStringList(history(1)), ['first account']);
      expect(fixture.history.clears, 1);

      await fixture.store.runSessionChange((_) async {
        fixture.users.id = 1;
      });
      await tester.pumpAndSettle();
      expect(find.text('first account'), findsOneWidget);
      fixture.session.markLoggedOut();
      await tester.pumpAndSettle();
      expect(find.text('first account'), findsNothing);
      await submit(tester, 'guest');
      await tester.tap(find.byKey(const Key('search-clear-button')));
      await tester.pumpAndSettle();
      expect(find.byType(InputChip), findsNothing);
      expect(prefs.getKeys(), {history(1)});
      expect(prefs.getStringList(history(1)), ['first account']);
    },
  );

  testWidgets(
    'a new owner never receives late posts, history or a replayed query',
    (tester) async {
      final fixture = _DiscoveryFixture();
      final oldHistory = Completer<List<String>>();
      final oldPosts = Completer<PagedResult<V2Post>>();
      fixture.history.pending = oldHistory;
      fixture.posts.pendingSearch = oldPosts;
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      await submit(tester, 'private term');
      fixture.history.pending = null;
      fixture.posts.pendingSearch = null;
      await fixture.store.runSessionChange((_) async {
        fixture.users.id = 2;
      });
      await tester.pump();
      oldHistory.complete(['late history']);
      oldPosts.complete(
        PagedResult(
          items: [
            V2Post.fromJson({'post_id': 8, 'content': 'late post'}),
          ],
        ),
      );
      await tester.pumpAndSettle();
      expect(fixture.posts.searches, ['private term']);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        isEmpty,
      );
      expect(find.text('late post'), findsNothing);
      expect(find.text('late history'), findsNothing);
      expect(find.byType(InputChip), findsNothing);
      expect(find.text('趋势标签'), findsOneWidget);
    },
  );

  testWidgets(
    'a fast account switch cannot replay a user query before the next frame',
    (tester) async {
      final fixture = _DiscoveryFixture();
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('用户'));
      await tester.pumpAndSettle();
      await submit(tester, 'private user');
      await tester.pumpAndSettle();
      await fixture.store.runSessionChange((_) async {
        fixture.users.id = 2;
      });
      await tester.pumpAndSettle();
      expect(fixture.users.searches, [('private user', 1)]);
      expect(find.text('private user page 1'), findsNothing);
      expect(find.text('Recommended account'), findsOneWidget);
    },
  );

  testWidgets(
    'late identity cannot restore old history or redirect a new write',
    (tester) async {
      SharedPreferences.setMockInitialValues({
        history(1): ['private'],
      });
      final fixture = _DiscoveryFixture();
      final pending = Completer<V2SelfUser>();
      fixture.users.pendingIdentity = pending;
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      await fixture.store.runSessionChange((_) async {
        fixture.users.pendingIdentity = null;
        fixture.users.id = 2;
      });
      await tester.pumpAndSettle();
      pending.complete(V2SelfUser.fromJson({'user_id': 1}));
      await tester.pumpAndSettle();
      expect(find.text('private'), findsNothing);
      await submit(tester, 'new query');
      await tester.pumpAndSettle();
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getStringList(history(1)), ['private']);
      expect(prefs.getStringList(history(2)), ['new query']);
    },
  );

  testWidgets('instant search waits for IME composition to finish', (
    tester,
  ) async {
    final fixture = _DiscoveryFixture();
    await tester.pumpWidget(fixture.screen());
    await tester.pumpAndSettle();
    await tester.showKeyboard(find.byType(TextField));
    tester.testTextInput.updateEditingValue(
      const TextEditingValue(text: '猫', composing: TextRange(start: 0, end: 1)),
    );
    await tester.pump(const Duration(milliseconds: 500));
    expect(fixture.posts.searches, isEmpty);
    tester.testTextInput.updateEditingValue(const TextEditingValue(text: '猫'));
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pumpAndSettle();
    expect(fixture.posts.searches, ['猫']);
  });

  testWidgets('late remote history cannot repopulate a cleared list', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({
      history(1): ['local'],
    });
    final fixture = _DiscoveryFixture();
    final old = Completer<List<String>>();
    fixture.history.pending = old;
    await tester.pumpWidget(fixture.screen());
    await tester.pumpAndSettle();
    await tester.tap(find.text('清除'));
    old.complete(['old']);
    await tester.pumpAndSettle();
    expect(find.byType(InputChip), findsNothing);
  });

  testWidgets(
    'Discover shows posts and groups, caps content and switches columns',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      final fixture = _DiscoveryFixture();
      await tester.pumpWidget(fixture.screen());
      for (final width in [340.0, 372.0, 640.0, 800.0, 1100.0]) {
        tester.view.physicalSize = Size(width, 1000);
        await tester.pumpAndSettle();
        expect(find.text('热门动态'), findsOneWidget);
        expect(find.text('推荐群组'), findsOneWidget);
        expect(find.text('Cat club'), findsOneWidget);
        final a = tester.getTopLeft(find.text('Trending post'));
        final b = tester.getTopLeft(find.text('Another post'));
        expect(a.dy == b.dy, width >= 372);
        expect(a.dx, greaterThanOrEqualTo((width - 640) / 2));
        expect(tester.takeException(), isNull);
      }
      expect(fixture.posts.trendingCalls, 1);
      expect(fixture.groups.calls, 1);
    },
  );

  for (final failedPosts in [true, false]) {
    testWidgets(
      'Discover retries only the failed ${failedPosts ? "posts" : "groups"} section',
      (tester) async {
        final fixture = _DiscoveryFixture();
        fixture.posts.failTrending = failedPosts;
        fixture.groups.fail = !failedPosts;
        await tester.pumpWidget(fixture.screen());
        await tester.pumpAndSettle();
        expect(
          find.text(failedPosts ? 'Cat club' : 'Trending post'),
          findsOneWidget,
        );
        expect(find.text('重试'), findsOneWidget);
        fixture.posts.failTrending = false;
        fixture.groups.fail = false;
        await tester.tap(find.text('重试'));
        await tester.pumpAndSettle();
        expect(find.text('Cat club'), findsOneWidget);
        expect(find.text('Trending post'), findsOneWidget);
        expect(fixture.posts.trendingCalls, failedPosts ? 2 : 1);
        expect(fixture.groups.calls, failedPosts ? 1 : 2);
      },
    );
  }

  testWidgets(
    'pending Discover never blocks debounced search or records partial input',
    (tester) async {
      final fixture = _DiscoveryFixture();
      final pending = Completer<List<V2Post>>();
      fixture.posts.pendingTrending = pending;
      await tester.pumpWidget(fixture.screen());
      await tester.pump();
      expect(find.byType(ListTileSkeleton), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'cat');
      await tester.pump(const Duration(milliseconds: 200));
      await tester.enterText(find.byType(TextField), 'cats');
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pumpAndSettle();
      expect(fixture.posts.searches, ['cats']);
      expect(find.text('没有找到相关内容'), findsOneWidget);
      pending.complete([]);
      await tester.tap(find.byKey(const Key('search-clear-button')));
      await tester.pumpAndSettle();
      expect(find.text('暂时没有动态'), findsOneWidget);
      expect(find.byType(InputChip), findsNothing);
    },
  );

  testWidgets(
    'global search is opt-in and uses the explicit discovery action',
    (tester) async {
      final fixture = _DiscoveryFixture();
      String? submitted;
      final router = GoRouter(
        routes: [
          GoRoute(path: '/', builder: (_, _) => const SearchScreen()),
          GoRoute(
            path: '/discover/results',
            builder: (_, state) {
              submitted = state.extra as String;
              return const SizedBox.shrink();
            },
          ),
        ],
      );
      addTearDown(router.dispose);
      await tester.pumpWidget(fixture.screen(router: router));
      await tester.pumpAndSettle();
      final action = find.widgetWithText(TextButton, '全站搜索');
      if (globalSearchEnabled) {
        expect(tester.widget<TextButton>(action).onPressed, isNull);
      }
      const query = '  猫%_  ';
      await tester.enterText(find.byType(TextField), query);
      if (globalSearchEnabled) {
        // The controller listener schedules a rebuild of the disabled button.
        await tester.pump();
        expect(tester.widget<TextButton>(action).onPressed, isNotNull);
        await tester.tap(action);
        await tester.pumpAndSettle();
        expect(submitted, query);
      } else {
        expect(action, findsNothing);
        expect(submitted, isNull);
      }
      expect(fixture.posts.lastSearchQuery, isNull);
    },
  );

  testWidgets(
    'post search shows matching tags and clears them with the query',
    (tester) async {
      final fixture = _DiscoveryFixture();
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Cats');
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      expect(fixture.posts.lastTagQuery, 'Cats');
      expect(find.widgetWithText(ActionChip, '#Cats'), findsOneWidget);
      await tester.tap(find.byKey(const Key('search-clear-button')));
      await tester.pumpAndSettle();
      expect(find.widgetWithText(ActionChip, '#Cats'), findsNothing);
    },
  );
  testWidgets(
    'Users tab recommends accounts and pages through submitted search results',
    (tester) async {
      final fixture = _DiscoveryFixture();
      await tester.pumpWidget(fixture.screen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('用户'));
      await tester.pumpAndSettle();
      expect(find.text('Recommended account'), findsOneWidget);

      await tester.enterText(find.byType(TextField), 'Alice');
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      expect(fixture.users.searches, [('Alice', 1)]);
      expect(find.text('Alice page 1'), findsOneWidget);
      expect(find.text('Recommended account'), findsNothing);
      await tester.tap(find.text('加载更多用户'));
      await tester.pumpAndSettle();
      expect(fixture.users.searches, [('Alice', 1), ('Alice', 2)]);
      expect(find.text('Alice page 1'), findsOneWidget);
      expect(find.text('Alice page 2'), findsOneWidget);

      await tester.tap(find.byKey(const Key('search-clear-button')));
      await tester.pumpAndSettle();
      expect(find.text('Recommended account'), findsOneWidget);
      expect(find.text('Alice page 1'), findsNothing);
    },
  );

  testWidgets('changing accounts discards a pending recommendation response', (
    tester,
  ) async {
    final fixture = _DiscoveryFixture();
    final old = Completer<List<V2PublicUser>>();
    fixture.users.pending = old;
    await tester.pumpWidget(fixture.screen());
    await tester.pumpAndSettle();
    await tester.tap(find.text('用户'));
    await tester.pump();
    expect(fixture.users.recommendationRequests, 1);
    fixture.users.pending = null;
    final finishSwitch = Completer<void>();
    final switching = fixture.store.runSessionChange(
      (_) => finishSwitch.future,
    );
    old.complete([_account(8, 'Old account recommendation')]);
    await tester.pump();
    expect(fixture.users.recommendationRequests, 1);
    expect(find.text('Old account recommendation'), findsNothing);
    finishSwitch.complete();
    await switching;
    await tester.pumpAndSettle();
    expect(fixture.users.recommendationRequests, 2);
    expect(find.text('Old account recommendation'), findsNothing);
    expect(find.text('Recommended account'), findsOneWidget);
  });

  testWidgets('search shows clear icon and empty results state', (
    tester,
  ) async {
    final api = _FakePostsApi();

    await tester.pumpWidget(
      ProviderScope(
        overrides: [postsApiProvider.overrideWithValue(api)],
        child: MaterialApp(
          locale: const Locale('zh'),
          localizationsDelegates: const [
            AppLocalizationsDelegate(),
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: AppLocalizations.supported,
          home: const SearchScreen(),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('search-clear-button')), findsNothing);
    expect(find.text('趋势标签'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'nope');
    await tester.pump();
    expect(find.byKey(const Key('search-clear-button')), findsOneWidget);

    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();

    expect(api.lastSearchQuery, 'nope');
    expect(find.byType(EmptyView), findsOneWidget);
    expect(find.text('没有找到相关内容'), findsOneWidget);

    await tester.tap(find.byKey(const Key('search-clear-button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('search-clear-button')), findsNothing);
    expect(find.text('趋势标签'), findsOneWidget);
    expect(find.text('没有找到相关内容'), findsNothing);

    final pending = Completer<PagedResult<V2Post>>();
    api.pendingSearch = pending;
    await tester.enterText(find.byType(TextField), 'old keyword');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pump();
    await tester.tap(find.byKey(const Key('search-clear-button')));
    pending.complete(const PagedResult<V2Post>(items: []));
    await tester.pumpAndSettle();
    expect(find.text('趋势标签'), findsOneWidget);
    expect(find.text('没有找到相关内容'), findsNothing);
  });
}

class _FakePostsApi extends PostsApi {
  _FakePostsApi()
    : super(ApiClient(config: _testConfig, tokenStore: _FakeTokenStore()));

  String? lastSearchQuery;
  final searches = <String>[];
  int trendingCalls = 0;
  bool failTrending = false;
  Completer<List<V2Post>>? pendingTrending;

  @override
  Future<List<V2Post>> getTrending({int limit = 10}) async {
    trendingCalls++;
    if (failTrending) throw StateError('posts unavailable');
    if (pendingTrending != null) return pendingTrending!.future;
    return [
      V2Post.fromJson({'post_id': 1, 'content': 'Trending post'}),
      V2Post.fromJson({'post_id': 2, 'content': 'Another post'}),
    ];
  }

  String? lastTagQuery;
  Completer<PagedResult<V2Post>>? pendingSearch;

  @override
  Future<List<V2TagItem>> getTrendingTags({int limit = 10}) async {
    return [V2TagItem(tagId: 1, name: 'flutter')];
  }

  @override
  Future<List<V2TagItem>> searchTags(String query) async {
    lastTagQuery = query;
    return [V2TagItem(tagId: 2, name: query)];
  }

  @override
  Future<PagedResult<V2Post>> searchPosts({
    required String query,
    int page = 1,
    int size = 20,
  }) async {
    lastSearchQuery = query;
    searches.add(query);
    final pending = pendingSearch;
    if (pending != null) return pending.future;
    return const PagedResult<V2Post>(
      items: [],
      meta: ApiMeta(page: 1, pageSize: 20, total: 0, hasNext: false),
    );
  }
}

class _Groups extends GroupsApi {
  _Groups(super.client);
  int calls = 0;
  bool fail = false;

  @override
  Future<List<V2Group>> popular({int limit = 10}) async {
    calls++;
    if (fail) throw StateError('groups unavailable');
    return [
      V2Group.fromJson({'group_id': 1, 'slug': 'cats', 'name': 'Cat club'}),
    ];
  }
}

class _History extends GlobalSearchApi {
  _History(super.client);
  Completer<List<String>>? pending;
  int clears = 0;

  @override
  Future<List<String>> getSearchHistory({int limit = 6}) async =>
      pending == null ? const [] : await pending!.future;

  @override
  Future<void> deleteSearchHistory({String? query, bool clear = false}) async {
    if (clear) clears++;
  }
}

class _DiscoveryFixture {
  final store = _FakeTokenStore();
  final posts = _FakePostsApi();
  late final client = ApiClient(config: _testConfig, tokenStore: store);
  late final users = _FakeUsersRepository(UsersApi(client));
  late final groups = _Groups(client);
  late final history = _History(client);
  late final session = AuthSessionController(store)..markLoggedIn();

  Widget screen({GoRouter? router}) => ProviderScope(
    overrides: [
      tokenStoreProvider.overrideWithValue(store),
      apiClientProvider.overrideWithValue(client),
      groupsApiProvider.overrideWithValue(groups),
      globalSearchApiProvider.overrideWithValue(history),
      postsApiProvider.overrideWithValue(posts),
      usersRepositoryProvider.overrideWithValue(users),
      authRepositoryProvider.overrideWithValue(
        AuthRepository(api: AuthApi(client), tokenStore: store),
      ),
      authSessionProvider.overrideWith((ref) => session),
    ],
    child: router == null
        ? const MaterialApp(home: SearchScreen())
        : MaterialApp.router(routerConfig: router),
  );
}

class _FakeUsersRepository extends UsersRepository {
  _FakeUsersRepository(super.api);

  int id = 1;
  Completer<V2SelfUser>? pendingIdentity;
  @override
  Future<V2SelfUser> getCurrentUser() async => pendingIdentity == null
      ? V2SelfUser.fromJson({'user_id': id})
      : await pendingIdentity!.future;

  final searches = <(String, int)>[];
  int recommendationRequests = 0;
  Completer<List<V2PublicUser>>? pending;

  @override
  Future<List<V2PublicUser>> recommendations({int limit = 10}) async {
    recommendationRequests++;
    final response = pending;
    if (response != null) return response.future;
    return [_account(7, 'Recommended account')];
  }

  @override
  Future<PagedResult<V2PublicUser>> searchUsers(
    String query, {
    int page = 1,
    int size = 20,
  }) async {
    searches.add((query, page));
    return PagedResult(
      items: [_account(page, '$query page $page')],
      meta: ApiMeta(page: page, pageSize: size, total: 2, hasNext: page == 1),
    );
  }
}

V2PublicUser _account(int id, String label) => V2PublicUser.fromJson({
  'user_id': id,
  'username': 'sample$id',
  'display_name': label,
});

const _testConfig = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

class _FakeTokenStore extends TokenStore {
  @override
  Future<TokenPair?> read() async => null;

  @override
  Future<void> write(TokenPair pair) async {}

  @override
  Future<void> clear() async {}

  @override
  Future<String> deviceFingerprint() async => 'test-device';
}
