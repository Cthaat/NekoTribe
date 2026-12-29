import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/features/users/presentation/billing_sandbox.dart';
import 'package:nekotribe/features/users/presentation/billing_sandbox_panel.dart';
import 'package:nekotribe/features/users/presentation/billing_screen.dart';
import 'package:nekotribe/features/users/presentation/pro_live_usage_ledger.dart';
import 'package:nekotribe/features/users/presentation/pro_screen.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';

const _order = '12345678-1234-4123-a123-1234abcd9753';
Map<String, Object?> _snapshot([String? status = 'active']) => {
  'sandbox': true,
  'periodDays': 30,
  'plans': {'Free': 20, 'Pro': 60},
  'quota': {
    'plan': status == null ? 'Free' : 'Pro',
    'windowSeconds': 60,
    'byok': true,
  },
  'order': status == null
      ? null
      : {
          'id': _order,
          'status': status,
          'periodStart': 1893456000000,
          'periodEnd': 1896048000000,
        },
  'invoices': [
    if (status != null)
      {
        'reference': 'SB-abcd9753',
        'issuedAt': 1893456000000,
        'amount': 0,
        'email': 'private@example.test',
      },
  ],
};

class _Tokens extends TokenStore {
  int account = 42;
  @override
  Future<String> deviceFingerprint() async => 'test';
  @override
  Future<TokenPair?> read() async {
    final data = base64Url.encode(utf8.encode(jsonEncode({'userId': account})));
    return TokenPair(
      accessToken: 'header.$data.test',
      refreshToken: 'fake',
      sessionId: '$account',
    );
  }
}

class _Harness {
  final tokens = _Tokens();
  final requests = <RequestOptions>[];
  final pending = <RequestInterceptorHandler>[];
  late final client =
      ApiClient(
          config: const AppConfig(
            apiBaseUrl: 'https://example.test',
            wsBaseUrl: 'wss://example.test',
            storageBaseUrl: 'https://example.test',
          ),
          tokenStore: tokens,
          dio: Dio(),
        )
        ..raw.interceptors.add(
          InterceptorsWrapper(
            onRequest: (options, handler) {
              requests.add(options);
              pending.add(handler);
            },
          ),
        );
  void reply(int i, Object data, {int status = 200}) => pending[i].resolve(
    Response(requestOptions: requests[i], data: data, statusCode: status),
  );
  Future<void> mount(
    WidgetTester tester, {
    Widget child = const BillingSandboxPanel(),
  }) async {
    addTearDown(client.dispose);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(tokens),
          authSessionProvider.overrideWith(
            (_) => AuthSessionController(tokens)..markLoggedIn(),
          ),
          apiClientProvider.overrideWithValue(client),
          proAccountUsageProvider.overrideWith((ref) async => null),
        ],
        child: MaterialApp(
          locale: const Locale('en'),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          home: Scaffold(body: child),
        ),
      ),
    );
    await _flushDio(tester);
  }
}

// Each interceptor schedules another zero-duration task in the fake clock.
Future<void> _flushDio(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 10));
  }
}

void main() {
  test(
    'only explicit sandbox snapshots with zero-value masked invoices are accepted',
    () {
      final active = SandboxSubscription.parse(_snapshot())!;
      expect(active.canCancel, isTrue);
      expect(active.invoices.single.maskedReference, 'SB-••••9753');
      expect(active.start, DateTime.utc(2030));
      expect(SandboxSubscription.parse(_snapshot(null))!.canCancel, isFalse);
      for (final input in [
        null,
        _snapshot('unknown'),
        _snapshot()..['sandbox'] = false,
        _snapshot()
          ..['invoices'] = [
            {'reference': 'SB-abcd9753', 'issuedAt': 1, 'amount': 1},
          ],
        _snapshot()
          ..['invoices'] = [
            {'reference': 'private@example.test', 'issuedAt': 1, 'amount': 0},
          ],
        _snapshot()
          ..['order'] = {
            'id': _order,
            'status': 'active',
            'periodStart': 4,
            'periodEnd': 3,
          },
      ]) {
        expect(SandboxSubscription.parse(input), isNull);
      }
    },
  );
  for (final screen in [const BillingScreen(), const ProScreen()]) {
    testWidgets('${screen.runtimeType} keeps live usage when disabled or 501', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1280, 1200);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final h = _Harness();
      await h.mount(tester, child: screen);
      expect(h.requests, hasLength(billingSandboxEnabled ? 1 : 0));
      if (billingSandboxEnabled) h.reply(0, {'sandbox': false}, status: 501);
      await _flushDio(tester);
      expect(find.byType(ProLiveUsageLedger), findsOneWidget);
      expect(find.text('Subscription sandbox'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }
  if (!billingSandboxEnabled) return;
  testWidgets('masked invoices and account-bound single cancellation', (
    tester,
  ) async {
    final h = _Harness();
    await h.mount(tester);
    final get = h.requests.single;
    expect(get.path, '/api/billing/sandbox/status');
    expect(get.method, 'GET');
    expect(get.headers['x-neko-billing-account'], '42');
    expect(get.headers['Authorization'], startsWith('Bearer '));
    h.reply(0, _snapshot());
    await _flushDio(tester);
    expect(find.text('Request limits per 60 seconds'), findsOneWidget);
    expect(find.text('30-day cycle'), findsOneWidget);
    expect(find.text('Free · 20'), findsOneWidget);
    expect(find.text('Pro · 60'), findsOneWidget);
    expect(find.textContaining('SB-••••9753'), findsOneWidget);
    expect(find.textContaining('abcd'), findsNothing);
    expect(find.textContaining('private'), findsNothing);
    final cancel = find.text('Cancel auto-renewal');
    await tester.tap(cancel);
    await tester.tap(cancel);
    await _flushDio(tester);
    expect(h.requests, hasLength(2));
    final post = h.requests.last;
    expect(post.method, 'POST');
    expect(post.path, '/api/billing/sandbox/cancel');
    expect(post.headers['x-neko-billing-account'], '42');
    expect(post.headers['x-neko-billing-order'], _order);
    expect(post.data, isNull);
    h.reply(1, _snapshot('cancel_at_period_end'));
    await _flushDio(tester);
    expect(cancel, findsNothing);
    expect(find.textContaining('Auto-renewal off'), findsOneWidget);
  });
  testWidgets('session revision clears panel and discards late cancellation', (
    tester,
  ) async {
    final h = _Harness();
    await h.mount(tester);
    h.reply(0, _snapshot());
    await _flushDio(tester);
    await tester.tap(find.text('Cancel auto-renewal'));
    await _flushDio(tester);
    await h.tokens.runSessionChange((_) async {
      h.tokens.account = 77;
    });
    await _flushDio(tester);
    expect(find.textContaining('9753'), findsNothing);
    expect(h.requests.last.headers['x-neko-billing-account'], '77');
    h.reply(2, _snapshot(null));
    await _flushDio(tester);
    h.reply(1, _snapshot('cancel_at_period_end'));
    await _flushDio(tester);
    expect(find.text('Free · No subscription'), findsOneWidget);
    expect(find.textContaining('9753'), findsNothing);
  });
}
