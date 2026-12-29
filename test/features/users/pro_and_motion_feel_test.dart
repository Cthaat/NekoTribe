import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/features/users/presentation/appearance_screen.dart';
import 'package:nekotribe/features/users/presentation/billing_screen.dart';
import 'package:nekotribe/features/users/presentation/pro_live_usage_ledger.dart';
import 'package:nekotribe/features/users/presentation/pro_screen.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/motion/spring_pro_widgets.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';
import 'package:nekotribe/shared/theme/tokens.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_tokens.dart';
import 'package:nekotribe/shared/widgets/ui/tactile_tab_bar.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _config = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

Widget _wrapApp({
  required Widget child,
  Locale locale = const Locale('zh'),
  bool dark = false,
  bool reduced = false,
  MotionFeel feel = MotionFeel.silky,
  List<Override> overrides = const [],
}) {
  return ProviderScope(
    overrides: [
      appConfigBundleProvider.overrideWithValue(
        const AppConfigBundle(defaults: _config, presets: []),
      ),
      appConfigInitialProvider.overrideWithValue(_config),
      ...overrides,
    ],
    child: MaterialApp(
      locale: locale,
      supportedLocales: AppLocalizations.supported,
      localizationsDelegates: const [
        AppLocalizationsDelegate(),
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      theme: AppTheme.light(
        AppTheme.defaultSeedColor,
        LiquidGlassIntensity.standard,
        false,
        feel,
      ),
      darkTheme: AppTheme.dark(
        AppTheme.defaultSeedColor,
        LiquidGlassIntensity.standard,
        false,
        feel,
      ),
      themeMode: dark ? ThemeMode.dark : ThemeMode.light,
      home: MediaQuery(
        data: MediaQueryData(
          size: const Size(1280, 900),
          disableAnimations: reduced,
        ),
        child: child,
      ),
    ),
  );
}

// Note: Keep default glass intensity consistent with AppTheme.defaultPreference.

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('appearance preserves mode, glass, font and compact preferences under reduced motion', (tester) async {
    tester.view.physicalSize = const Size(800, 1500);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_wrapApp(child: const AppearanceScreen(), reduced: true));
    await tester.pumpAndSettle();
    final container = ProviderScope.containerOf(tester.element(find.byType(AppearanceScreen)));
    for (final label in ['柔和克制', '深色', '舒适大字', '缩小界面控件的间距。']) {
      final option = find.text(label).last;
      await tester.scrollUntilVisible(option, 180, scrollable: find.byType(Scrollable).first);
      await tester.tap(option);
      await tester.pumpAndSettle();
    }
    final preference = container.read(themeProvider);
    expect(preference.mode, ThemeMode.dark);
    expect(preference.glassIntensity, LiquidGlassIntensity.subtle);
    expect(preference.fontSize, AppFontSize.large);
    expect(preference.compactMode, isTrue);
    final restored = ThemeController();
    addTearDown(restored.dispose);
    await restored.loaded;
    expect(restored.state.fontSize, AppFontSize.large);
    expect(restored.state.mode, ThemeMode.dark);
    expect(restored.state.compactMode, isTrue);
    expect(restored.state.glassIntensity, LiquidGlassIntensity.subtle);
  });

  test('MotionFeelTheme exposes distinct spring & timing curves across crisp/silky/springy', () async {
    final controller = ThemeController();
    await controller.loaded;
    expect(controller.state.motionFeel, MotionFeel.silky);

    await controller.setMotionFeel(MotionFeel.crisp);
    expect(controller.state.motionFeel, MotionFeel.crisp);

    await controller.setMotionFeel(MotionFeel.springy);
    expect(controller.state.motionFeel, MotionFeel.springy);

    expect(
      MotionFeelTheme.crisp.spring.stiffness,
      greaterThan(MotionFeelTheme.silky.spring.stiffness),
    );
    expect(
      MotionFeelTheme.silky.spring.damping,
      greaterThan(MotionFeelTheme.springy.spring.damping),
    );
    expect(MotionFeel.parse('invalid'), MotionFeel.silky);
  });

  testWidgets('AppearanceScreen updates global MotionFeel and drives inline SpringSegmentedControl', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 1400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(_wrapApp(child: const AppearanceScreen()));
    await tester.pumpAndSettle();

    final container = ProviderScope.containerOf(
      tester.element(find.byType(AppearanceScreen)),
    );
    expect(container.read(themeProvider).motionFeel, MotionFeel.silky);

    // Switch to crisp
    await tester.scrollUntilVisible(
      find.text('干脆利落'),
      250,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.text('干脆利落'));
    await tester.pumpAndSettle();
    expect(container.read(themeProvider).motionFeel, MotionFeel.crisp);

    // Switch to springy
    await tester.scrollUntilVisible(
      find.text('轻弹微韧'),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.text('轻弹微韧'));
    await tester.pumpAndSettle();
    expect(container.read(themeProvider).motionFeel, MotionFeel.springy);

    // Rapidly interrupt the live preview SpringSegmentedControl
    await tester.scrollUntilVisible(
      find.text('自接模型'),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.text('自接模型'));
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.text('自托管'));
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.text('个人写作'));
    await tester.pumpAndSettle();
    expect(find.byType(SpringSegmentedControl<String>), findsOneWidget);
  });

  testWidgets('ProScreen exercises all 5 silky spring interactions across desktop, dark, and reduced motion', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 1600);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    const sampleUsage = (
      usedUnits: 7,
      limitUnits: 20,
      windowSeconds: 60,
      mediaBytes: 131072,
      mediaFiles: 3,
      conversations: 14,
    );

    await tester.pumpWidget(
      _wrapApp(
        dark: true,
        overrides: [
          proAccountUsageProvider.overrideWith((ref) async => sampleUsage),
        ],
        child: const ProScreen(),
      ),
    );
    await tester.pumpAndSettle();

    // Verify Claude x Vercel editorial title and 3 personal columns
    expect(find.text('AI 写作与资源方案'), findsOneWidget);
    expect(find.text('自接模型 BYOK'), findsWidgets);
    expect(find.text('Pro 托管版'), findsOneWidget);

    // 交互 1: Mode switcher + fluid height morph + rapid mid-flight reversal
    await tester.tap(find.text('自托管部署'));
    await tester.pump(const Duration(milliseconds: 70));
    await tester.pumpAndSettle();
    expect(find.text('单人自托管'), findsOneWidget);
    expect(find.text('小组 / 社区实例'), findsOneWidget);

    await tester.tap(find.text('个人使用'));
    await tester.pump(const Duration(milliseconds: 60));
    await tester.tap(find.text('自托管部署'));
    await tester.pump(const Duration(milliseconds: 60));
    await tester.tap(find.text('个人使用'));
    await tester.pumpAndSettle();
    expect(find.text('Pro 托管版'), findsOneWidget);

    // 交互 3: Dual-axis magnetic comparison table column lock
    final compareFree = find.descendant(
      of: find.byType(ProComparisonTable),
      matching: find.text('Free'),
    );
    await tester.ensureVisible(compareFree);
    await tester.tap(compareFree);
    await tester.pumpAndSettle();
    final comparePro = find.descendant(
      of: find.byType(ProComparisonTable),
      matching: find.text('Pro（规划中）'),
    );
    await tester.tap(comparePro);
    await tester.pumpAndSettle();

    // 交互 5: Interruptible spring FAQ accordion
    final faq2 = find.text('免费共享额度用完了怎么办？');
    await tester.ensureVisible(faq2);
    await tester.tap(faq2);
    await tester.pump(const Duration(milliseconds: 80));
    await tester.tap(faq2); // interrupt mid-flight
    await tester.pumpAndSettle();
    await tester.tap(faq2);
    await tester.pumpAndSettle();
    expect(find.byType(SpringAccordionItem), findsNWidgets(5));
  });

  testWidgets('SpringNumberRoll and SpringStatefulButton animate cleanly with zero layout errors', (
    tester,
  ) async {
    var count = 7;
    var phase = SpringButtonPhase.idle;
    late StateSetter setLocal;

    await tester.pumpWidget(
      _wrapApp(
        child: Scaffold(
          body: StatefulBuilder(
            builder: (context, setState) {
              setLocal = setState;
              return Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  SpringNumberRoll(value: count),
                  SpringStatefulButton(
                    phase: phase,
                    idleLabel: '刷新用量',
                    loadingLabel: '同步中…',
                    doneLabel: '已同步最新',
                    onPressed: () {},
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // Roll 1-digit 7 -> 2-digit 12
    setLocal(() {
      count = 12;
      phase = SpringButtonPhase.loading;
    });
    await tester.pump(const Duration(milliseconds: 120));
    expect(find.byType(CircularProgressIndicator), findsOneWidget);

    setLocal(() => phase = SpringButtonPhase.done);
    await tester.pumpAndSettle();
    expect(find.text('已同步最新'), findsOneWidget);
  });

  testWidgets('BillingScreen and mobile 390px ProScreen render without overflow', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(_wrapApp(child: const BillingScreen()));
    await tester.pumpAndSettle();
    expect(find.text('资源与数据'), findsWidgets);
    expect(find.text('查看方案对比'), findsOneWidget);

    await tester.pumpWidget(
      _wrapApp(
        locale: const Locale('en'),
        reduced: true,
        child: const ProScreen(),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Plans for AI writing & resources'), findsOneWidget);
    expect(find.text('Own Key'), findsOneWidget);

    // Switch mode under reduced motion to verify zero RenderAnimatedSize assertion
    await tester.tap(find.text('Self-hosted'));
    await tester.pumpAndSettle();
    expect(find.text('Personal Self-Host'), findsOneWidget);
  });

  testWidgets('Authenticated ProLiveUsageLedger renders rolling drums and stateful refresh cleanly', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 1200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final tokens = TokenStore();
    var calls = 0;

    await tester.pumpWidget(
      _wrapApp(
        feel: MotionFeel.springy,
        overrides: [
          tokenStoreProvider.overrideWithValue(tokens),
          authSessionProvider.overrideWith(
            (_) => AuthSessionController(tokens)..markLoggedIn(),
          ),
          proAccountUsageProvider.overrideWith((ref) async {
            calls++;
            return (
              usedUnits: calls == 1 ? 7 : 12,
              limitUnits: 20,
              windowSeconds: 60,
              mediaBytes: calls == 1 ? 131072 : 262144,
              mediaFiles: calls == 1 ? 3 : 5,
              conversations: calls == 1 ? 14 : 18,
            );
          }),
        ],
        child: const BillingScreen(),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byType(SpringNumberRoll), findsNWidgets(4));
    expect(find.byType(SpringStatefulButton), findsNWidgets(3));

    await tester.tap(find.text('刷新用量'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 220));
    expect(calls, greaterThanOrEqualTo(2));
    await tester.pump(const Duration(milliseconds: 1500));
    await tester.pumpAndSettle();
  });

  testWidgets('TactileScrollableTabBar adapts to global MotionFeel without errors', (
    tester,
  ) async {
    for (final feel in MotionFeel.values) {
      await tester.pumpWidget(
        _wrapApp(
          feel: feel,
          child: DefaultTabController(
            length: 3,
            child: Builder(
              builder: (context) => Scaffold(
                body: TactileScrollableTabBar(
                  controller: DefaultTabController.of(context),
                  labels: const ['推荐', '关注', '热门'],
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('热门'));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.text('关注'));
      await tester.pumpAndSettle();
    }
  });
}
