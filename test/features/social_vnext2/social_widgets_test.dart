import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/storage/asset_url_resolver.dart';
import 'package:nekotribe/features/social_vnext2/post_reaction_bar.dart';
import 'package:nekotribe/features/social_vnext2/profile_cover_banner.dart';
import 'package:nekotribe/features/social_vnext2/social_session.dart';
import 'package:nekotribe/features/social_vnext2/user_status_badge.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/widgets/app_avatar.dart';

const _first = (viewerId: 1, revision: 2);
const _second = (viewerId: 2, revision: 3);
const _uuid = '12345678-1234-4123-a123-1234abcd9753';
const _image = '/storage/posts/images/7/2026/12/$_uuid.png';
const _original = '/storage/posts/b13/v1/7/1/$_uuid/original';
const _like = (emoji: '👍', count: 2, reactedByMe: true);

Widget _app(Widget child) => MaterialApp(
  locale: const Locale('en'),
  localizationsDelegates: const [AppLocalizationsDelegate()],
  home: Scaffold(body: child),
);
Widget _bar({
  SocialSession active = _first,
  SocialSession source = _first,
  int post = 10,
  List<PostReaction> rows = const [],
  SetReaction? change,
}) => PostReactionBar(
  active: active,
  source: source,
  postId: post,
  reactions: rows,
  onChange: change ?? (_, _, _, _) async => true,
);

void main() {
  test(
    'cover paths bind the profile owner and exclude groups and preview variants',
    () {
      expect(ProfileCoverBanner.accepts(7, _image), isTrue);
      expect(ProfileCoverBanner.accepts(7, _original), isTrue);
      expect(ProfileCoverBanner.accepts(6, _image), isFalse);
      for (final url in [
        'https://elsewhere.test$_image',
        '$_image?x=1',
        _image.replaceFirst('posts', 'groups'),
        _original.replaceFirst('original', 'thumb.jpg'),
        '',
      ]) {
        expect(ProfileCoverBanner.accepts(7, url), isFalse);
      }
    },
  );

  test('reaction totals are deduplicated and invalid rows are ignored', () {
    expect(
      PostReactionBar.normalize([
        _like,
        _like,
        (emoji: 'x', count: 9, reactedByMe: true),
        (emoji: '🎉', count: -1, reactedByMe: false),
      ]),
      {'👍': _like},
    );
  });

  testWidgets('inactive or stale session shows no media, status, or actions', (
    tester,
  ) async {
    for (final active in <SocialSession?>[
      null,
      _second,
      (viewerId: 1, revision: 3),
      if (!socialVNext2Enabled) _first,
    ]) {
      await tester.pumpWidget(
        _app(
          Column(
            children: [
              ProfileCoverBanner(
                active: active,
                source: _first,
                userId: 7,
                coverUrl: _image,
              ),
              UserStatusBadge(
                active: active,
                source: _first,
                emoji: '☕',
                text: 'Break',
                expiresAt: DateTime.now().toUtc().add(const Duration(hours: 1)),
              ),
              PostReactionBar(
                active: active,
                source: _first,
                postId: 10,
                reactions: const [_like],
                onChange: (_, _, _, _) async => fail('inactive'),
              ),
            ],
          ),
        ),
      );
      await tester.pump();
      expect(find.byType(AppMediaImage), findsNothing);
      expect(find.textContaining('Break'), findsNothing);
      expect(find.byType(TextButton), findsNothing);
    }
  });

  if (!socialVNext2Enabled) return;
  testWidgets('profile banner uses the profile image semantics', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          assetUrlResolverProvider.overrideWithValue(
            AssetUrlResolver(
              const AppConfig(
                apiBaseUrl: 'https://example.test',
                wsBaseUrl: 'wss://example.test',
                storageBaseUrl: 'https://example.test',
              ),
            ),
          ),
        ],
        child: _app(
          const ProfileCoverBanner(
            active: _first,
            source: _first,
            userId: 7,
            coverUrl: _image,
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.bySemanticsLabel('Profile cover'), findsOneWidget);
    expect(
      tester.widget<AppMediaImage>(find.byType(AppMediaImage)).url,
      _image,
    );
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('status reschedules and disappears at the UTC boundary', (
    tester,
  ) async {
    final start = DateTime.utc(2030, 1, 1, 23, 59, 59);
    var now = start;
    Widget badge(int seconds) => _app(
      UserStatusBadge(
        active: _first,
        source: _first,
        emoji: '☕',
        text: 'Break',
        expiresAt: start.add(Duration(seconds: seconds)),
        clock: () => now.toLocal(),
      ),
    );
    await tester.pumpWidget(badge(0));
    await tester.pump();
    expect(find.textContaining('Break'), findsNothing);
    await tester.pumpWidget(badge(1));
    expect(find.bySemanticsLabel('User status · ☕ Break'), findsOneWidget);
    await tester.pumpWidget(badge(2));
    now = start.add(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    expect(find.textContaining('Break'), findsOneWidget);
    now = start.add(const Duration(seconds: 2));
    await tester.pump(const Duration(seconds: 1));
    expect(find.textContaining('Break'), findsNothing);
    await tester.pumpWidget(badge(90000));
    expect(find.textContaining('Break'), findsNothing);
  });
  testWidgets('resume rechecks status after background expiry', (tester) async {
    var now = DateTime.utc(2030);
    await tester.pumpWidget(
      _app(
        UserStatusBadge(
          active: _first,
          source: _first,
          emoji: '☕',
          text: 'Break',
          expiresAt: now.add(const Duration(hours: 1)),
          clock: () => now,
        ),
      ),
    );
    await tester.pump();
    expect(find.textContaining('Break'), findsOneWidget);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    now = now.add(const Duration(hours: 2));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(find.textContaining('Break'), findsNothing);
  });
  testWidgets('one in-flight reaction, haptic feedback, undo and retry', (
    tester,
  ) async {
    final calls = <bool>[];
    final request = Completer<bool>();
    final haptics = <Object?>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'HapticFeedback.vibrate') haptics.add(call.arguments);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    await tester.pumpWidget(
      _app(
        _bar(
          rows: [_like, _like],
          change: (session, id, emoji, present) async {
            expect((session, id, emoji), (_first, 10, '👍'));
            calls.add(present);
            if (calls.length == 1) return request.future;
            if (calls.length == 2) throw Exception('offline');
            return true;
          },
        ),
      ),
    );
    await tester.pump();
    expect(find.bySemanticsLabel('Remove reaction 👍 · 2'), findsOneWidget);
    await tester.tap(find.text('👍 2'));
    await tester.tap(find.text('👍 2'));
    await tester.pump();
    expect(calls, [false]);
    expect(haptics, ['HapticFeedbackType.selectionClick']);
    request.complete(true);
    await tester.pumpAndSettle();
    expect(find.bySemanticsLabel('Add reaction 👍 · 1'), findsOneWidget);
    await tester.tap(find.text('👍 1'));
    await tester.pumpAndSettle();
    expect(find.text('👍 1'), findsOneWidget);
    await tester.tap(find.text('👍 1'));
    await tester.pumpAndSettle();
    expect(calls, [false, true, true]);
    expect(find.text('👍 2'), findsOneWidget);
  });
  testWidgets('three selections disable only new additions', (tester) async {
    await tester.pumpWidget(
      _app(
        _bar(
          rows: const [
            _like,
            (emoji: '❤️', count: 1, reactedByMe: true),
            (emoji: '😂', count: 1, reactedByMe: true),
          ],
        ),
      ),
    );
    await tester.pump();
    TextButton other() =>
        tester.widget<TextButton>(find.widgetWithText(TextButton, '🎉'));
    expect(other().onPressed, isNull);
    await tester.tap(find.text('👍 2'));
    await tester.pumpAndSettle();
    expect(other().onPressed, isNotNull);
  });
  testWidgets(
    'late completion cannot mutate a replacement viewer, post or snapshot',
    (tester) async {
      for (final next in [
        _bar(active: _second, source: _second),
        _bar(post: 11),
        _bar(rows: [_like]),
      ]) {
        final request = Completer<bool>();
        await tester.pumpWidget(
          _app(_bar(change: (_, _, _, _) => request.future)),
        );
        await tester.pump();
        await tester.tap(find.text('🎉'));
        await tester.pumpWidget(_app(next));
        request.complete(true);
        await tester.pumpAndSettle();
        expect(find.text('🎉'), findsOneWidget);
        expect(find.text('🎉 1'), findsNothing);
      }
    },
  );
}
