import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/features/search/presentation/global_search_results.dart';
import 'package:nekotribe/features/notifications/data/unread_summary.dart';
import 'package:nekotribe/features/notifications/presentation/unread_summary_controller.dart';
import 'package:go_router/go_router.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/features/notifications/data/notifications_api.dart';
import 'package:nekotribe/features/realtime/data/realtime_service.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/routing/app_shell.dart';
import 'package:nekotribe/shared/widgets/desktop_command_palette.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_bars.dart';

void main() {
  GoRouter buildRouter({String initialLocation = '/feed', Widget? feed}) {
    return GoRouter(
      initialLocation: initialLocation,
      routes: [
        ShellRoute(
          builder: (context, state, child) => AppShell(child: child),
          routes: [
            GoRoute(
              path: '/feed',
              builder: (_, __) => feed ?? const Text('feed route'),
            ),
            GoRoute(
              path: '/discover',
              builder: (_, __) => const Text('discover route'),
            ),
            GoRoute(
              path: '/discover/results',
              builder: (_, state) => Text('global ${state.extra}'),
            ),
            GoRoute(
              path: '/groups',
              builder: (_, __) => const Text('groups route'),
            ),
            GoRoute(
              path: '/notifications',
              builder: (_, __) => const Text('notifications route'),
            ),
          ],
        ),
        GoRoute(
          path: '/tweet/search/:query',
          builder: (_, state) => Text('posts ${state.pathParameters['query']}'),
        ),
        GoRoute(
          path: '/meow',
          builder: (_, __) => const Text('compose post route'),
        ),
        GoRoute(
          path: '/account/profile',
          builder: (_, __) => const Text('profile edit route'),
        ),
      ],
    );
  }

  Future<void> openPalette(WidgetTester tester, {bool mac = false}) async {
    final modifier = mac
        ? LogicalKeyboardKey.metaLeft
        : LogicalKeyboardKey.controlLeft;
    await tester.sendKeyDownEvent(modifier);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
    await tester.sendKeyUpEvent(modifier);
    await tester.pumpAndSettle();
    expect(find.byType(DesktopCommandPalette), findsOneWidget);
  }

  Future<void> pumpShell(WidgetTester tester) async {
    final router = buildRouter(feed: const Scaffold(body: TextField()));
    addTearDown(router.dispose);
    await tester.pumpWidget(
      ProviderScope(
        overrides: _shellConfigOverrides,
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets(
    'Ctrl+K works from an editor, ignores duplicate opens and Escape closes',
    (tester) async {
      await pumpShell(tester);
      await tester.tap(find.byType(TextField));
      await tester.pump();
      await openPalette(tester);
      await openPalette(tester);
      expect(find.text('搜索或跳转到页面'), findsOneWidget);
      expect(find.byTooltip('关闭 (Esc)'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.byType(DesktopCommandPalette), findsNothing);
      expect(find.byType(TextField), findsOneWidget);
    },
  );

  testWidgets('arrow keys select a command and Enter opens Discover', (
    tester,
  ) async {
    await pumpShell(tester);
    await openPalette(tester);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
    await tester.pump();
    expect(
      tester.widget<ListTile>(find.widgetWithText(ListTile, '发现')).selected,
      isTrue,
    );
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(find.text('discover route'), findsOneWidget);
    expect(find.byType(DesktopCommandPalette), findsNothing);
  });

  testWidgets('Cmd+K submits an intact query including reserved characters', (
    tester,
  ) async {
    await pumpShell(tester);
    await openPalette(tester, mac: true);
    const query = '猫 / ?#%';
    await tester.enterText(
      find.descendant(
        of: find.byType(DesktopCommandPalette),
        matching: find.byType(TextField),
      ),
      query,
    );
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(
      find.text(globalSearchEnabled ? 'global $query' : 'posts $query'),
      findsOneWidget,
    );
    expect(find.byType(DesktopCommandPalette), findsNothing);
  });

  testWidgets('desktop discover keeps shell compose button', (tester) async {
    tester.view
      ..physicalSize = const Size(1200, 800)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final router = buildRouter(initialLocation: '/discover');
    addTearDown(router.dispose);

    await tester.pumpWidget(
      ProviderScope(
        overrides: _shellConfigOverrides,
        child: MaterialApp.router(
          routerConfig: router,
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: AppLocalizations.supported,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('discover route'), findsOneWidget);
    expect(find.byKey(const Key('app-shell-compose-button')), findsOneWidget);
  });

  testWidgets('mobile discover hides bottom navigation bar', (tester) async {
    tester.view
      ..physicalSize = const Size(390, 844)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final router = buildRouter(initialLocation: '/discover');
    addTearDown(router.dispose);

    await tester.pumpWidget(
      ProviderScope(
        overrides: _shellConfigOverrides,
        child: MaterialApp.router(
          routerConfig: router,
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: AppLocalizations.supported,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('discover route'), findsOneWidget);
    expect(find.byType(LiquidGlassNavDock), findsNothing);
  });

  for (final reducedMotion in [false, true]) {
    testWidgets(
      'mobile feed dock stays tappable with reduced motion $reducedMotion',
      (tester) async {
        tester.view
          ..physicalSize = const Size(390, 844)
          ..devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final router = buildRouter(
          feed: ListView.builder(
            key: const Key('long-feed'),
            itemCount: 40,
            itemExtent: 80,
            itemBuilder: (_, index) => Text('post $index'),
          ),
        );
        addTearDown(router.dispose);
        await tester.pumpWidget(
          ProviderScope(
            overrides: _shellConfigOverrides,
            child: MaterialApp.router(
              routerConfig: router,
              localizationsDelegates: const [AppLocalizationsDelegate()],
              supportedLocales: AppLocalizations.supported,
              builder: (context, child) => MediaQuery(
                data: MediaQuery.of(
                  context,
                ).copyWith(disableAnimations: reducedMotion),
                child: child!,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        final dock = find.byType(LiquidGlassNavDock);
        final feed = find.byKey(const Key('long-feed'));
        final expanded = tester.getRect(dock);
        await tester.drag(feed, const Offset(0, -220));
        await tester.pumpAndSettle();

        final scrolled = tester.getRect(dock);
        expect(dock.hitTestable(), findsOneWidget);
        if (reducedMotion) {
          expect(scrolled, expanded);
        } else {
          expect(scrolled.top, greaterThan(expanded.top));
          expect(scrolled.bottom, lessThanOrEqualTo(844));
          expect(
            scrolled.width,
            inInclusiveRange(expanded.width * .9, expanded.width),
          );
        }

        await tester.drag(feed, const Offset(0, 100));
        await tester.pumpAndSettle();
        expect(tester.getRect(dock), expanded);
      },
    );
  }

  testWidgets('desktop publish button opens the post composer route', (
    tester,
  ) async {
    tester.view
      ..physicalSize = const Size(1200, 800)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final router = buildRouter();
    addTearDown(router.dispose);

    await tester.pumpWidget(
      ProviderScope(
        overrides: _shellConfigOverrides,
        child: MaterialApp.router(
          routerConfig: router,
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: AppLocalizations.supported,
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('app-shell-compose-button')));
    await tester.pumpAndSettle();

    expect(find.text('compose post route'), findsOneWidget);
    expect(find.text('profile edit route'), findsNothing);
  });

  testWidgets('desktop notifications nav shows unread badge count', (
    tester,
  ) async {
    tester.view
      ..physicalSize = const Size(1200, 800)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final router = buildRouter();
    addTearDown(router.dispose);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          ..._shellConfigOverrides,
          summaryNotificationCount.overrideWithValue(3),
        ],
        child: MaterialApp.router(
          routerConfig: router,
          localizationsDelegates: const [AppLocalizationsDelegate()],
          supportedLocales: AppLocalizations.supported,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byType(Badge), findsWidgets);
    expect(find.text('3'), findsOneWidget);
  });

  testWidgets('notification events and recovery refresh the badge on feed', (
    tester,
  ) async {
    final router = buildRouter();
    addTearDown(router.dispose);
    final store = _BadgeSession();
    final socket = _BadgeRealtime(store);
    final alternate = _BadgeRealtime(store);
    final api = _BadgeNotifications(store);
    addTearDown(socket.dispose);
    addTearDown(alternate.dispose);
    final selectedSocket = StateProvider<RealtimeService>((_) => socket);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          ..._shellConfigOverrides,
          tokenStoreProvider.overrideWithValue(store),
          realtimeServiceProvider.overrideWith(
            (ref) => ref.watch(selectedSocket),
          ),
          notificationsApiProvider.overrideWithValue(api),
          unreadSummaryProvider.overrideWith(
            (ref) => UnreadSummaryController(
              store: store,
              service: ref.watch(realtimeServiceProvider),
              authenticated: ref.watch(
                authSessionProvider.select((s) => s.isAuthenticated),
              ),
              fetch: () async => _badgeUnreadSummary(await api.unreadCount()),
            ),
          ),
        ],
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('feed route'), findsOneWidget);
    expect(find.text('3'), findsOneWidget);
    expect(api.reads, 1);

    api.count = 7;
    socket.emitHint();
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
    expect(find.text('7'), findsOneWidget);
    expect(api.reads, 2);

    api.count = 8;
    socket.ready.add((
      generation: socket.connectionGeneration,
      transport: false,
    ));
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
    expect(find.text('8'), findsOneWidget);
    expect(api.reads, 3);

    final switching = Completer<void>();
    final transition = store.runSessionChange((_) => switching.future);
    socket.emitHint();
    await tester.pump(const Duration(milliseconds: 150));
    expect(find.text('8'), findsNothing);
    expect(api.reads, 3);
    api.count = 9;
    switching.complete();
    await transition;
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
    expect(find.text('9'), findsOneWidget);
    expect(api.reads, 4);

    final container = ProviderScope.containerOf(
      tester.element(find.byType(AppShell)),
    );
    api.count = 11;
    container.read(selectedSocket.notifier).state = alternate;
    await tester.pump();
    expect(find.text('9'), findsNothing);
    socket.emitHint();

    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
    expect(find.text('11'), findsOneWidget);
    expect(api.reads, 5);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('mobile bottom nav shows groups destination', (tester) async {
    tester.view
      ..physicalSize = const Size(390, 844)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final router = buildRouter();
    addTearDown(router.dispose);

    await tester.pumpWidget(
      ProviderScope(
        overrides: _shellConfigOverrides,
        child: MaterialApp.router(
          locale: const Locale('zh'),
          routerConfig: router,
          localizationsDelegates: const [
            AppLocalizationsDelegate(),
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: AppLocalizations.supported,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('群组'), findsOneWidget);
    expect(find.byType(LiquidGlassNavDock), findsOneWidget);

    await tester.tap(find.text('群组'));
    await tester.pumpAndSettle();

    expect(find.text('groups route'), findsOneWidget);
  });

  testWidgets('shell opens groups as selected primary tab on mobile', (
    tester,
  ) async {
    tester.view
      ..physicalSize = const Size(390, 844)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final router = GoRouter(
      initialLocation: '/groups',
      routes: [
        ShellRoute(
          builder: (context, state, child) => AppShell(child: child),
          routes: [
            GoRoute(path: '/feed', builder: (_, __) => const Text('feed')),
            GoRoute(path: '/groups', builder: (_, __) => const Text('groups')),
            GoRoute(
              path: '/notifications',
              builder: (_, __) => const Text('notifications'),
            ),
            GoRoute(path: '/chat', builder: (_, __) => const Text('chat')),
            GoRoute(path: '/me', builder: (_, __) => const Text('me')),
          ],
        ),
      ],
    );
    addTearDown(router.dispose);

    await tester.pumpWidget(
      ProviderScope(
        overrides: _shellConfigOverrides,
        child: MaterialApp.router(
          locale: const Locale('zh'),
          routerConfig: router,
          localizationsDelegates: const [
            AppLocalizationsDelegate(),
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: AppLocalizations.supported,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('groups'), findsOneWidget);
    expect(find.byType(LiquidGlassNavDock), findsOneWidget);
  });
}

const _badgeConfig = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

final _shellConfigOverrides = [
  appConfigBundleProvider.overrideWithValue(
    const AppConfigBundle(defaults: _badgeConfig, presets: []),
  ),
  appConfigInitialProvider.overrideWithValue(_badgeConfig),
];

UnreadSummary _badgeUnreadSummary(int notificationsUnread) =>
    UnreadSummary.fromEnvelope({
      'code': 200,
      'message': 'OK',
      'meta': null,
      'data': {
        'notifications_unread': notificationsUnread,
        'dm_unread': 0,
        'channel_unread': 0,
        'mentions_unread': 0,
        'group_invites_pending': 0,
        'moderation_pending': 0,
        'updated_at': '2099-01-01T00:00:00.000Z',
      },
    });

class _BadgeSession extends TokenStore {
  @override
  Future<TokenPair?> read() async => const TokenPair(
    accessToken: 'test-token',
    refreshToken: 'test-refresh',
    sessionId: 'test-session',
  );
}

class _BadgeNotifications extends NotificationsApi {
  _BadgeNotifications(TokenStore store)
    : super(ApiClient(config: _badgeConfig, tokenStore: store));

  int reads = 0;
  int count = 3;

  @override
  Future<int> unreadCount() async {
    reads++;
    return count;
  }
}

class _BadgeRealtime extends RealtimeService {
  _BadgeRealtime(TokenStore store)
    : super(config: _badgeConfig, tokenStore: store);

  final recovered = StreamController<int>.broadcast(sync: true);
  final ready = StreamController<SubscriptionReady>.broadcast(sync: true);
  final listeners = <RealtimeListener>{};

  @override
  Stream<int> get recovery => recovered.stream;

  @override
  Stream<SubscriptionReady> get subscriptionReady => ready.stream;

  @override
  Future<void> connect() async {}

  @override
  void addListener(RealtimeListener listener) => listeners.add(listener);

  @override
  void removeListener(RealtimeListener listener) => listeners.remove(listener);

  void emitHint() {
    for (final listener in listeners.toList()) {
      listener({
        'type': 'unread_summary_invalidated',
        'timestamp': 1,
        'data': {'server_id': 'a'},
      });
    }
  }

  @override
  Future<void> dispose() async {
    await ready.close();
    await recovered.close();
    await super.dispose();
  }
}
