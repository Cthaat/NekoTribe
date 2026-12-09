import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/features/users/presentation/appearance_screen.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_controls.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_tokens.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _config = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

Widget _wrap({
  required Widget child,
  ThemeData? theme,
  bool reduced = false,
}) {
  return ProviderScope(
    overrides: [
      appConfigBundleProvider.overrideWithValue(
        const AppConfigBundle(defaults: _config, presets: []),
      ),
      appConfigInitialProvider.overrideWithValue(_config),
    ],
    child: MaterialApp(
      locale: const Locale('en'),
      localizationsDelegates: const [AppLocalizationsDelegate()],
      theme: theme ?? AppTheme.light(const Color(0xFF007AFF)),
      home: MediaQuery(
        data: MediaQueryData(disableAnimations: reduced),
        child: Scaffold(body: child),
      ),
    ),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('LiquidGlassButton handles clear, tinted, and disabled states', (
    tester,
  ) async {
    var clearTaps = 0;
    var tintedTaps = 0;
    var disabledTaps = 0;

    await tester.pumpWidget(
      _wrap(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            LiquidGlassButton(
              material: LiquidGlassMaterial.clear,
              size: LiquidGlassControlSize.sm,
              onPressed: () => clearTaps++,
              child: const Text('Clear Action'),
            ),
            LiquidGlassButton(
              material: LiquidGlassMaterial.tinted,
              size: LiquidGlassControlSize.lg,
              onPressed: () => tintedTaps++,
              child: const Text('Tinted Action'),
            ),
            const LiquidGlassButton(
              onPressed: null,
              child: Text('Disabled Action'),
            ),
          ],
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Clear Action'));
    await tester.tap(find.text('Tinted Action'));
    await tester.tap(find.text('Disabled Action'));
    await tester.pumpAndSettle();

    expect(clearTaps, 1);
    expect(tintedTaps, 1);
    expect(disabledTaps, 0);
  });

  testWidgets('LiquidGlassCard renders cleanly in light and dark themes', (
    tester,
  ) async {
    for (final theme in [
      AppTheme.light(const Color(0xFF007AFF)),
      AppTheme.dark(const Color(0xFF007AFF)),
    ]) {
      var tapped = 0;
      await tester.pumpWidget(
        _wrap(
          theme: theme,
          child: Center(
            child: LiquidGlassCard(
              interactive: true,
              onTap: () => tapped++,
              child: const Text('Glass Card Body'),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Glass Card Body'));
      await tester.pumpAndSettle();
      expect(tapped, 1);
    }
  });

  testWidgets(
    'LiquidGlassBadge supports continuous marquee and static reduced-motion text',
    (tester) async {
      await tester.pumpWidget(
        _wrap(
          reduced: false,
          child: const Center(
            child: LiquidGlassBadge(label: 'Neko', continuous: true),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 250));
      expect(find.text('Neko'), findsNWidgets(3));

      await tester.pumpWidget(
        _wrap(
          reduced: true,
          child: const Center(
            child: LiquidGlassBadge(label: 'Neko', continuous: true),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Neko'), findsOneWidget);
    },
  );

  testWidgets(
    'LiquidGlassSlideToConfirm resets short drag, triggers full drag, and supports reduced motion tap',
    (tester) async {
      var confirms = 0;
      await tester.pumpWidget(
        _wrap(
          child: Center(
            child: SizedBox(
              width: 280,
              child: LiquidGlassSlideToConfirm(
                label: 'Slide to confirm',
                successLabel: 'Confirmed',
                resetAfter: const Duration(milliseconds: 200),
                onConfirm: () => confirms++,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final slider = find.byType(LiquidGlassSlideToConfirm);
      await tester.drag(slider, const Offset(40, 0));
      await tester.pumpAndSettle();
      expect(confirms, 0);
      expect(find.text('Slide to confirm'), findsOneWidget);

      await tester.drag(slider, const Offset(250, 0));
      await tester.pump(const Duration(milliseconds: 50));
      expect(confirms, 1);
      expect(find.text('Confirmed'), findsOneWidget);

      await tester.pump(const Duration(milliseconds: 250));
      await tester.pumpAndSettle();
      expect(find.text('Slide to confirm'), findsOneWidget);

      await tester.pumpWidget(
        _wrap(
          reduced: true,
          child: Center(
            child: SizedBox(
              width: 280,
              child: LiquidGlassSlideToConfirm(
                label: 'Slide to confirm',
                successLabel: 'Confirmed',
                resetAfter: const Duration(milliseconds: 200),
                onConfirm: () => confirms++,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byType(LiquidGlassSlideToConfirm));
      await tester.pump();
      expect(confirms, 2);
      await tester.pump(const Duration(milliseconds: 250));
      await tester.pumpAndSettle();
    },
  );

  testWidgets('AppearanceScreen Live Studio controls update studio and intensity state', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(900, 1400);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetPhysicalSize);

    await tester.pumpWidget(_wrap(child: const AppearanceScreen()));
    await tester.pumpAndSettle();

    expect(find.text('Impeller Optical Shader'), findsOneWidget);
    expect(find.byType(LiquidGlassCard), findsOneWidget);
    expect(find.byType(LiquidGlassBadge), findsOneWidget);
    expect(find.byType(LiquidGlassSlideToConfirm), findsOneWidget);

    await tester.tap(find.text('Clear Glass'));
    await tester.pumpAndSettle();
    expect(find.text('+1'), findsOneWidget);

    final container = ProviderScope.containerOf(
      tester.element(find.byType(AppearanceScreen)),
    );
    expect(
      container.read(themeProvider).glassIntensity,
      LiquidGlassIntensity.standard,
    );
    await tester.tap(find.text('Tinted Glass'));
    await tester.pumpAndSettle();
    expect(
      container.read(themeProvider).glassIntensity,
      LiquidGlassIntensity.subtle,
    );
  });
}
