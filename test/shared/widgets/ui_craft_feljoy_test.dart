import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/shared/motion/animated_count.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_surface.dart';
import 'package:nekotribe/shared/widgets/ui/floating_context_hud.dart';
import 'package:nekotribe/shared/widgets/ui/otp_slot_input.dart';

void main() {
  group('OtpSlotInput', () {
    testWidgets('uses a single TextField, tabular digits, and synchronized error tint', (
      tester,
    ) async {
      final controller = TextEditingController();
      addTearDown(controller.dispose);
      var shakeKey = 0;
      var hasError = false;

      await tester.pumpWidget(
        StatefulBuilder(
          builder: (context, setState) => MaterialApp(
            home: Scaffold(
              body: Column(
                children: [
                  OtpSlotInput(
                    controller: controller,
                    labelText: 'Verification code',
                    hasError: hasError,
                    errorShakeKey: shakeKey,
                  ),
                  TextButton(
                    onPressed: () => setState(() {
                      hasError = true;
                      shakeKey++;
                    }),
                    child: const Text('Trigger error'),
                  ),
                ],
              ),
            ),
          ),
        ),
      );

      expect(find.byType(TextField), findsOneWidget);
      await tester.enterText(find.byType(TextField), '482910');
      await tester.pumpAndSettle();

      for (final ch in ['4', '8', '2', '9', '1', '0']) {
        final finder = find.text(ch);
        expect(finder, findsOneWidget);
        final text = tester.widget<Text>(finder);
        expect(text.style?.fontFeatures, contains(const FontFeature.tabularFigures()));
      }

      await tester.tap(find.text('Trigger error'));
      await tester.pump();
      final scheme = Theme.of(tester.element(find.byType(OtpSlotInput))).colorScheme;
      final errorCells = tester
          .widgetList<AnimatedContainer>(find.byType(AnimatedContainer))
          .where((c) {
            final dec = c.decoration as BoxDecoration?;
            return dec?.border is Border &&
                (dec!.border! as Border).top.color == scheme.error;
          });
      expect(errorCells.length, 6);
      await tester.pump(const Duration(milliseconds: 120));
      final shakeTransform = tester.widget<Transform>(
        find.descendant(
          of: find.byType(OtpSlotInput),
          matching: find.byType(Transform),
        ).first,
      );
      expect(shakeTransform.transform.getTranslation().x, isNot(0.0));
      await tester.pumpAndSettle();
    });

    testWidgets('skips horizontal shake when animations are disabled', (tester) async {
      final controller = TextEditingController();
      addTearDown(controller.dispose);
      var shakeKey = 0;

      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(disableAnimations: true),
          child: StatefulBuilder(
            builder: (context, setState) => MaterialApp(
              home: Scaffold(
                body: Column(
                  children: [
                    OtpSlotInput(
                      controller: controller,
                      hasError: shakeKey > 0,
                      errorShakeKey: shakeKey,
                    ),
                    TextButton(
                      onPressed: () => setState(() => shakeKey++),
                      child: const Text('Shake'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('Shake'));
      await tester.pump(const Duration(milliseconds: 100));
      final transform = tester.widget<Transform>(
        find.descendant(
          of: find.byType(OtpSlotInput),
          matching: find.byType(Transform),
        ).first,
      );
      expect(transform.transform.getTranslation().x, 0.0);
    });
  });

  group('FloatingContextHud and AnimatedCount', () {
    testWidgets('FloatingContextHud transitions frosted pill with tabular counter', (
      tester,
    ) async {
      var visible = false;
      var cleared = false;

      await tester.pumpWidget(
        StatefulBuilder(
          builder: (context, setState) => MaterialApp(
            home: Scaffold(
              body: Column(
                children: [
                  TextButton(
                    onPressed: () => setState(() => visible = !visible),
                    child: const Text('Toggle HUD'),
                  ),
                  FloatingContextHud(
                    visible: visible,
                    count: 3,
                    clearLabel: 'Cancel',
                    onClear: () => cleared = true,
                    action: FilledButton(
                      onPressed: () {},
                      child: const Text('Bulk apply'),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );

      expect(tester.widget<AnimatedOpacity>(find.byType(AnimatedOpacity)).opacity, 0.0);
      await tester.tap(find.text('Toggle HUD'));
      await tester.pumpAndSettle();
      expect(find.byType(LiquidGlassSurface), findsOneWidget);
      expect(tester.widget<AnimatedOpacity>(find.byType(AnimatedOpacity)).opacity, 1.0);
      expect(find.text('3'), findsOneWidget);

      await tester.tap(find.byIcon(Icons.close_rounded));
      expect(cleared, isTrue);
    });

    testWidgets('AnimatedCount formats 99+ with tabular figures and respects reduced motion', (
      tester,
    ) async {
      var count = 5;
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(disableAnimations: true),
          child: StatefulBuilder(
            builder: (context, setState) => MaterialApp(
              home: Scaffold(
                body: Column(
                  children: [
                    AnimatedCount(
                      count: count,
                      format: (n) => n > 99 ? '99+' : '$n',
                    ),
                    TextButton(
                      onPressed: () => setState(() => count = 120),
                      child: const Text('Bump'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );

      expect(find.text('5'), findsOneWidget);
      await tester.tap(find.text('Bump'));
      await tester.pump();
      final text = tester.widget<Text>(find.text('99+'));
      expect(text.style?.fontFeatures, contains(const FontFeature.tabularFigures()));
    });
  });
}
