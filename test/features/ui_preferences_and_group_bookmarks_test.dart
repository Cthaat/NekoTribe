import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:nekotribe/features/groups/domain/group_models.dart';
import 'package:nekotribe/features/groups/presentation/group_post_card.dart';
import 'package:nekotribe/features/users/data/ui_preferences_api.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';
import 'package:nekotribe/shared/theme/tokens.dart';
import 'package:nekotribe/shared/widgets/glass/liquid_glass_tokens.dart';

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  test('V2UiPreferences parses payload and ThemeController syncs without echo', () async {
    final parsed = V2UiPreferences.fromJson({
      'user_id': 7,
      'theme_mode': 'dark',
      'font_size': 'large',
      'compact_mode': true,
      'motion_feel': 'crisp',
      'glass_intensity': 'subtle',
      'updated_at': '2026-12-16T12:00:00.000Z',
    });
    expect(parsed.userId, 7);
    expect(parsed.themeMode, 'dark');
    expect(parsed.fontSize, 'large');
    expect(parsed.compactMode, isTrue);
    expect(parsed.motionFeel, 'crisp');
    expect(parsed.glassIntensity, 'subtle');

    final sent = <Map<String, dynamic>>[];
    final controller = ThemeController();
    await controller.loaded;
    controller.setRemoteSync((payload) async {
      sent.add(payload);
    });

    // Applying remote preferences must NOT trigger a loopback PATCH.
    await controller.applyRemotePreferences(
      themeMode: parsed.themeMode,
      fontSize: parsed.fontSize,
      compactMode: parsed.compactMode,
      motionFeel: parsed.motionFeel,
      glassIntensity: parsed.glassIntensity,
    );
    await Future<void>.delayed(const Duration(milliseconds: 220));
    expect(sent, isEmpty);
    expect(controller.state.mode, ThemeMode.dark);
    expect(controller.state.fontSize, AppFontSize.large);
    expect(controller.state.compactMode, isTrue);
    expect(controller.state.motionFeel, MotionFeel.crisp);
    expect(controller.state.glassIntensity, LiquidGlassIntensity.subtle);

    // Local user changes MUST debounce and emit a remote PATCH.
    await controller.setMotionFeel(MotionFeel.springy);
    await Future<void>.delayed(const Duration(milliseconds: 220));
    expect(sent.length, 1);
    expect(sent.single['motion_feel'], 'springy');
    expect(sent.single['theme_mode'], 'dark');
    expect(sent.single['compact_mode'], isTrue);
    controller.dispose();
  });

  testWidgets('V2GroupPost parses bookmark flag and GroupPostCard fires onBookmark', (
    tester,
  ) async {
    final post = V2GroupPost.fromJson({
      'post_id': 101,
      'group_id': 7,
      'group_name': 'Writers',
      'group_slug': 'writers',
      'bookmarked_at': '2026-12-16T10:00:00.000Z',
      'author': {
        'user_id': 3,
        'username': 'linmo',
        'display_name': '林墨',
        'avatar_url': '',
      },
      'content': 'Hello group bookmarks',
      'media_urls': const <String>[],
      'is_pinned': false,
      'is_announcement': false,
      'likes_count': 4,
      'comments_count': 2,
      'views_count': 10,
      'is_liked_by_me': false,
      'is_bookmarked_by_me': true,
      'created_at': '2026-12-16T09:00:00.000Z',
      'updated_at': '2026-12-16T09:00:00.000Z',
    });
    expect(post.isBookmarkedByMe, isTrue);
    expect(post.groupSlug, 'writers');
    expect(post.copyWith(isBookmarkedByMe: false).isBookmarkedByMe, isFalse);

    var tapped = 0;
    await tester.pumpWidget(
      MaterialApp(
        locale: const Locale('en'),
        supportedLocales: AppLocalizations.supported,
        localizationsDelegates: const [AppLocalizationsDelegate()],
        home: Scaffold(
          body: GroupPostCard(
            post: post,
            onTap: () {},
            onLike: () {},
            onBookmark: () => tapped++,
            onReport: () {},
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.byIcon(Icons.bookmark), findsOneWidget);
    await tester.tap(find.byIcon(Icons.bookmark));
    await tester.pump();
    expect(tapped, 1);
  });
}
