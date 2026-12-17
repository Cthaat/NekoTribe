import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/features/users/data/feedback_api.dart';
import 'package:nekotribe/features/users/presentation/about_screen.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';

class _FakeFeedbackApi extends UserFeedbackApi {
  _FakeFeedbackApi()
    : super(
        ApiClient(
          config: const AppConfig(
            apiBaseUrl: 'https://example.invalid',
            storageBaseUrl: 'https://example.invalid',
            wsBaseUrl: 'wss://example.invalid',
          ),
          tokenStore: TokenStore(),
        ),
      );

  final List<V2UserFeedbackRecord> stored = [];
  int createCalls = 0;

  @override
  Future<List<V2UserFeedbackRecord>> listMyFeedback({
    int page = 1,
    int pageSize = 20,
  }) async {
    return List<V2UserFeedbackRecord>.from(stored);
  }

  @override
  Future<V2UserFeedbackRecord> createFeedback({
    required String category,
    required String subject,
    required String message,
    String? pagePath,
  }) async {
    createCalls++;
    final rec = V2UserFeedbackRecord(
      feedbackId: 100 + createCalls,
      userId: 7,
      category: category,
      subject: subject,
      message: message,
      pagePath: pagePath,
      clientPlatform: 'flutter',
      status: 'open',
      createdAt: '2026-12-16T12:00:00Z',
    );
    stored.insert(0, rec);
    return rec;
  }
}

class _FakeAuthSessionController extends AuthSessionController {
  _FakeAuthSessionController(AuthSessionState initial) : super(TokenStore()) {
    state = initial;
  }
}

void main() {
  test('V2UserFeedbackRecord parses server JSON cleanly', () {
    final rec = V2UserFeedbackRecord.fromJson(<String, dynamic>{
      'feedback_id': 42,
      'user_id': 7,
      'category': 'ux',
      'subject': '弹簧动效很顺滑',
      'message': '三个手感曲线切换体验很自然。',
      'page_path': '/about',
      'client_platform': 'flutter',
      'status': 'acknowledged',
      'created_at': '2026-12-16T12:00:00Z',
    });
    expect(rec.feedbackId, 42);
    expect(rec.category, 'ux');
    expect(rec.clientPlatform, 'flutter');
    expect(rec.status, 'acknowledged');
    expect(rec.pagePath, '/about');
  });

  testWidgets('AboutScreen opens in-app feedback sheet and submits to server', (
    tester,
  ) async {
    final fakeApi = _FakeFeedbackApi();
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          userFeedbackApiProvider.overrideWithValue(fakeApi),
          authSessionProvider.overrideWith(
            (_) => _FakeAuthSessionController(
              const AuthSessionState(isAuthenticated: true, loading: false),
            ),
          ),
        ],
        child: const MaterialApp(
          locale: Locale('zh'),
          localizationsDelegates: [
            AppLocalizationsDelegate(),
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: AppLocalizations.supported,
          home: AboutScreen(),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('站内反馈'), findsOneWidget);
    await tester.tap(find.text('站内反馈'));
    await tester.pumpAndSettle();

    expect(find.text('我的提交记录'), findsOneWidget);
    await tester.tap(find.text('交互体验'));
    await tester.pumpAndSettle();

    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), '关于页反馈测试');
    await tester.enterText(fields.at(1), '提交至后端 N_USER_FEEDBACK 的完整闭环验证。');
    await tester.pumpAndSettle();

    await tester.tap(find.text('提交反馈'));
    await tester.pumpAndSettle();

    expect(fakeApi.createCalls, 1);
    expect(fakeApi.stored.first.category, 'ux');
    expect(fakeApi.stored.first.subject, '关于页反馈测试');
    expect(find.text('关于页反馈测试'), findsOneWidget);
  });
}
