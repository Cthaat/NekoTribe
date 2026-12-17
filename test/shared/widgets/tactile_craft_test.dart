import 'dart:math' as math;
import 'dart:ui' show PointerDeviceKind;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/shared/motion/animated_count.dart';
import 'package:nekotribe/shared/motion/directional_switcher.dart';
import 'package:nekotribe/shared/motion/theme_reveal.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';
import 'package:nekotribe/shared/theme/tokens.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_bars.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_surface.dart';
import 'package:nekotribe/shared/widgets/ui/surface_card.dart';
import 'package:nekotribe/shared/widgets/ui/stat_tile.dart';
import 'package:nekotribe/shared/widgets/ui/tactile_reorder.dart';
import 'package:nekotribe/shared/widgets/ui/tactile_tab_bar.dart';

void main() {
  group('LiquidGlassSegmentedControl extensions', () {
    testWidgets(
      'shows gliding hover pill on pointer hover, supports optionKeys and hasSelection=false, and locks when disabled',
      (tester) async {
        final selected = ValueNotifier<String>('all');
        final enabled = ValueNotifier<bool>(true);
        final hasSelection = ValueNotifier<bool>(false);
        addTearDown(selected.dispose);
        addTearDown(enabled.dispose);
        addTearDown(hasSelection.dispose);

        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.light(),
            home: Scaffold(
              body: Center(
                child: SizedBox(
                  width: 360,
                  child: AnimatedBuilder(
                    animation: Listenable.merge([
                      selected,
                      enabled,
                      hasSelection,
                    ]),
                    builder: (_, _) => LiquidGlassSegmentedControl<String>(
                      selected: selected.value,
                      enabled: enabled.value,
                      hasSelection: hasSelection.value,
                      options: const [
                        ('all', 'All'),
                        ('unread', 'Unread'),
                        ('mentions', 'Mentions'),
                      ],
                      optionKeys: const {
                        'unread': Key('test-unread-option'),
                      },
                      onSelect: (next) {
                        selected.value = next;
                        hasSelection.value = true;
                      },
                    ),
                  ),
                ),
              ),
            ),
          ),
        );

        expect(find.byKey(const Key('test-unread-option')), findsOneWidget);
        expect(find.byKey(const ValueKey('segment-lens')), findsNothing);
        expect(find.byKey(const ValueKey('segment-hover-pill')), findsNothing);

        final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
        await gesture.addPointer(location: Offset.zero);
        addTearDown(gesture.removePointer);

        await gesture.moveTo(tester.getCenter(find.text('Mentions')));
        await tester.pump();
        expect(find.byKey(const ValueKey('segment-hover-pill')), findsOneWidget);

        await gesture.moveTo(tester.getCenter(find.text('Unread')));
        await tester.pump();
        await tester.tap(find.byKey(const Key('test-unread-option')));
        await tester.pumpAndSettle();
        expect(selected.value, 'unread');
        expect(hasSelection.value, isTrue);
        expect(find.byKey(const ValueKey('segment-lens')), findsOneWidget);

        enabled.value = false;
        await tester.pump();
        await tester.tap(find.text('All'), warnIfMissed: false);
        await tester.pumpAndSettle();
        expect(selected.value, 'unread');
      },
    );
  });

  group('TactileScrollableTabBar', () {
    testWidgets('supports drag scrubbing and hover pill across 7 variable-width tabs', (
      tester,
    ) async {
      final controller = TabController(length: 7, vsync: tester);
      addTearDown(controller.dispose);
      final labels = const [
        'Overview',
        'Content Queue',
        'Reports',
        'Users',
        'Appeals',
        'Settings',
        'AI Operations',
      ];

      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: Scaffold(
            body: Center(
              child: SizedBox(
                width: 900,
                child: TactileScrollableTabBar(
                  controller: controller,
                  labels: labels,
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      for (final label in labels) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.byKey(const ValueKey('tactile-tab-indicator')), findsOneWidget);

      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      addTearDown(mouse.removePointer);
      await mouse.moveTo(tester.getCenter(find.text('Reports')));
      await tester.pump();
      expect(find.byKey(const ValueKey('tactile-tab-hover-pill')), findsOneWidget);

      await tester.dragFrom(
        tester.getCenter(find.text('Overview')),
        tester.getCenter(find.text('Reports')) - tester.getCenter(find.text('Overview')),
      );
      await tester.pumpAndSettle();
      expect(controller.index, 2);
    });

    testWidgets('suppresses hover pill under reduced motion', (tester) async {
      final controller = TabController(length: 3, vsync: tester);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(disableAnimations: true),
          child: MaterialApp(
            theme: AppTheme.light(),
            home: Scaffold(
              body: TactileScrollableTabBar(
                controller: controller,
                labels: const ['First', 'Second', 'Third'],
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      addTearDown(mouse.removePointer);
      await mouse.moveTo(tester.getCenter(find.text('Second')));
      await tester.pump();
      expect(find.byKey(const ValueKey('tactile-tab-hover-pill')), findsNothing);
    });
  });

  group('DirectionalTabSwitcher', () {
    testWidgets('slides forward on higher index, back on lower index, and swaps instantly when reduced', (
      tester,
    ) async {
      final index = ValueNotifier<int>(0);
      addTearDown(index.dispose);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ValueListenableBuilder<int>(
              valueListenable: index,
              builder: (_, value, _) => DirectionalTabSwitcher(
                index: value,
                child: Text('Tab $value', key: ValueKey<int>(value)),
              ),
            ),
          ),
        ),
      );

      index.value = 1;
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 20));
      final forwardTransform = tester.widget<Transform>(
        find.ancestor(
          of: find.text('Tab 1'),
          matching: find.byType(Transform),
        ).first,
      );
      expect(forwardTransform.transform.getTranslation().x, greaterThan(0));
      await tester.pumpAndSettle();

      index.value = 0;
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 20));
      final backTransform = tester.widget<Transform>(
        find.ancestor(
          of: find.text('Tab 0'),
          matching: find.byType(Transform),
        ).first,
      );
      expect(backTransform.transform.getTranslation().x, lessThan(0));
      await tester.pumpAndSettle();
    });

    testWidgets('honors MediaQuery.disableAnimations by swapping cleanly', (tester) async {
      final index = ValueNotifier<int>(0);
      addTearDown(index.dispose);

      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(disableAnimations: true),
          child: MaterialApp(
            home: Scaffold(
              body: ValueListenableBuilder<int>(
                valueListenable: index,
                builder: (_, value, _) => DirectionalTabSwitcher(
                  index: value,
                  child: Text('Reduced $value', key: ValueKey<int>(value)),
                ),
              ),
            ),
          ),
        ),
      );

      index.value = 1;
      await tester.pump();
      expect(find.text('Reduced 1'), findsOneWidget);
      expect(find.text('Reduced 0'), findsNothing);
    });
  });

  group('TactileReorder', () {
    test('reorderItems moves forward and backward without mutating source', () {
      final source = ['a', 'b', 'c', 'd'];
      expect(reorderItems(source, 0, 3), ['b', 'c', 'a', 'd']);
      expect(reorderItems(source, 3, 1), ['a', 'd', 'b', 'c']);
      expect(reorderItems(source, 1, 1), ['a', 'b', 'c', 'd']);
      expect(source, ['a', 'b', 'c', 'd']);
    });

    testWidgets('TactileHorizontalReorderList renders drag handles cleanly', (
      tester,
    ) async {
      final items = ['one', 'two', 'three'];
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: Scaffold(
            body: SizedBox(
              height: 110,
              child: TactileHorizontalReorderList(
                itemCount: items.length,
                itemKey: (i) => ValueKey(items[i]),
                onReorder: (_, _) {},
                itemBuilder: (_, i) => ReorderableDelayedDragStartListener(
                  index: i,
                  child: SizedBox(width: 100, child: Text(items[i])),
                ),
              ),
            ),
          ),
        ),
      );

      expect(find.text('one'), findsOneWidget);
      expect(find.text('two'), findsOneWidget);
      expect(find.text('three'), findsOneWidget);
    });
  });

  group('StatTile and SurfaceCard', () {
    testWidgets('StatTile animates integer counts with tabular figures and SurfaceCard stays glass-free', (
      tester,
    ) async {
      for (final theme in [AppTheme.light(), AppTheme.dark()]) {
        await tester.pumpWidget(
          MaterialApp(
            theme: theme,
            home: const Scaffold(
              body: Column(
                children: [
                  StatTile(icon: Icons.bar_chart, label: 'Posts', value: '42'),
                  StatTile(icon: Icons.percent, label: 'Rate', value: '98%'),
                ],
              ),
            ),
          ),
        );

        expect(find.byType(AnimatedCount), findsOneWidget);
        final rateText = tester.widget<Text>(find.text('98%'));
        expect(
          rateText.style?.fontFeatures,
          contains(const FontFeature.tabularFigures()),
        );
        expect(find.byType(SurfaceCard), findsNWidgets(2));
        expect(
          find.descendant(
            of: find.byType(SurfaceCard),
            matching: find.byType(BackdropFilter),
          ),
          findsNothing,
        );
        expect(
          find.descendant(
            of: find.byType(SurfaceCard),
            matching: find.byType(LiquidGlassSurface),
          ),
          findsNothing,
        );
      }
    });
  });

  group('ThemeRevealScope and ThemeToggleButton', () {
    test('computeCircularRevealRadius computes max distance to viewport corners', () {
      expect(
        computeCircularRevealRadius(const Offset(10, 20), const Size(100, 200)),
        closeTo(math.sqrt(90 * 90 + 180 * 180), 1e-6),
      );
      expect(
        computeCircularRevealRadius(const Offset(5, 5), Size.zero),
        0,
      );
    });

    for (final reducedMotion in [false, true]) {
      testWidgets(
        'ThemeToggleButton toggles light and dark in one click (reducedMotion=$reducedMotion)',
        (tester) async {
          SharedPreferences.setMockInitialValues({'nekotribe.theme_mode': 'light'});

          await tester.pumpWidget(
            ProviderScope(
              child: ThemeRevealScope(
                builder: (_, isRevealing) => Consumer(
                  builder: (_, ref, _) {
                    final pref = ref.watch(themeProvider);
                    return MaterialApp(
                      theme: AppTheme.light(),
                      darkTheme: AppTheme.dark(),
                      themeMode: pref.mode,
                      themeAnimationDuration: isRevealing
                          ? Duration.zero
                          : AppMotion.base,
                      builder: (context, child) => MediaQuery(
                        data: MediaQuery.of(context).copyWith(
                          disableAnimations: reducedMotion,
                        ),
                        child: child!,
                      ),
                      home: const Scaffold(
                        body: Center(child: ThemeToggleButton()),
                      ),
                    );
                  },
                ),
              ),
            ),
          );
          await tester.pumpAndSettle();

          expect(find.byIcon(Icons.dark_mode_rounded), findsOneWidget);
          expect(find.byIcon(Icons.light_mode_rounded), findsNothing);

          await tester.tap(find.byKey(const Key('app-shell-theme-toggle')));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 120));
          await tester.pumpAndSettle();

          expect(find.byIcon(Icons.light_mode_rounded), findsOneWidget);
          expect(find.byIcon(Icons.dark_mode_rounded), findsNothing);
          expect(find.byKey(const Key('theme-reveal-overlay')), findsNothing);

          await tester.tap(find.byKey(const Key('app-shell-theme-toggle')));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 120));
          await tester.pumpAndSettle();

          expect(find.byIcon(Icons.dark_mode_rounded), findsOneWidget);
          expect(find.byIcon(Icons.light_mode_rounded), findsNothing);
          expect(find.byKey(const Key('theme-reveal-overlay')), findsNothing);
        },
      );
    }
  });
}
