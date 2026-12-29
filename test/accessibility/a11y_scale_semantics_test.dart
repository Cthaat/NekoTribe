import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_response.dart';
import 'package:nekotribe/features/groups/data/groups_api.dart';
import 'package:nekotribe/features/groups/domain/group_models.dart';
import 'package:nekotribe/features/groups/presentation/group_manage_screen.dart';
import 'package:nekotribe/features/notifications/data/notifications_api.dart';
import 'package:nekotribe/features/notifications/domain/notification_models.dart';
import 'package:nekotribe/features/notifications/presentation/notifications_screen.dart';
import 'package:nekotribe/features/posts/presentation/compose_post_screen.dart';
import 'package:nekotribe/features/realtime/data/realtime_service.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/tokens.dart';

void main() {
  for (final width in [320.0, 1100.0]) {
    for (final language in ['zh', 'en']) {
      group('$language at $width px, 200% text with reduced motion', () {
        final l10n = AppLocalizations(Locale(language));
        void button(WidgetTester tester, String key) {
          final label = l10n.t(key);
          final target = find.byTooltip(label);
          expect(target, findsOneWidget);
          expect(
            tester.getSemantics(target),
            isSemantics(label: label, isButton: true, hasTapAction: true),
          );
        }

        testWidgets('composer exposes drafts, image and video actions', (
          tester,
        ) async {
          await _mount(tester, const ComposePostScreen(), width, language);
          button(tester, 'draft.title');
          await tester.ensureVisible(find.byTooltip(l10n.t('compose.media')));
          await tester.pumpAndSettle();
          button(tester, 'compose.media');
          button(tester, 'compose.video');
          if (width == 320) {
            await tester.enterText(
              find.byKey(const Key('compose-content-field')),
              'Hello',
            );
            await tester.pumpAndSettle();
            button(tester, 'compose.publish');
          }
          expect(tester.takeException(), isNull);
        });

        testWidgets(
          'group owner can reach settings and pending member actions',
          (tester) async {
            await _mount(
              tester,
              const GroupManageScreen(slug: 'cats'),
              width,
              language,
            );
            button(tester, 'group.audit.title');
            button(tester, 'group.upload_avatar');
            final approve = find.byKey(const Key('group-member-approve-7'));
            await tester.scrollUntilVisible(
              approve,
              300,
              scrollable: find.byType(Scrollable).first,
            );
            await tester.pumpAndSettle();
            button(tester, 'group.approve_member');
            button(tester, 'group.reject_member');
            expect(tester.takeException(), isNull);
          },
        );

        testWidgets(
          'notification controls remain actionable and transition without motion',
          (tester) async {
            final fixture = await _mount(
              tester,
              const NotificationsScreen(),
              width,
              language,
            );
            button(tester, 'notification.filter');
            button(tester, 'notification.mark_listed_read');
            button(tester, 'notification.mark_all_read');
            final tile = find.ancestor(
              of: find.text('Title'),
              matching: find.byType(AnimatedContainer),
            );
            expect(
              tester.widget<AnimatedContainer>(tile.first).duration,
              Duration.zero,
            );
            await tester.tap(
              find.byKey(const Key('notifications-mark-listed-read')),
            );
            await tester.pumpAndSettle();
            expect(fixture.notifications.marked, [7]);
            await tester.tap(
              find.byKey(const Key('notifications-toggle-trash')),
            );
            await tester.pumpAndSettle();
            expect(
              find.text(l10n.t('notification.trash_empty')),
              findsOneWidget,
            );
            expect(tester.takeException(), isNull);
          },
        );
      });
    }
  }

  testWidgets('changing slug discards delayed group state', (tester) async {
    final slug = ValueNotifier('delayed');
    addTearDown(slug.dispose);
    final fixture = await _mount(
      tester,
      ValueListenableBuilder(
        valueListenable: slug,
        builder: (_, value, _) => GroupManageScreen(slug: value),
      ),
      1100,
      'zh',
      settle: false,
    );
    slug.value = 'cats';
    await tester.pumpAndSettle();
    final field = find.byKey(const Key('group-manage-name-field'));
    expect(tester.widget<TextField>(field).controller!.text, 'cats');
    await tester.enterText(field, 'my edit');
    fixture.groups.delayed.complete(_group('delayed'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(field).controller!.text, 'my edit');
    expect(fixture.groups.memberReads, [1]);
  });
}

Future<({_Groups groups, _Notifications notifications})> _mount(
  WidgetTester tester,
  Widget home,
  double width,
  String language, {
  bool settle = true,
}) async {
  tester.view
    ..devicePixelRatio = 1
    ..physicalSize = Size(width, 900);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final tokens = _Tokens();
  final client = ApiClient(config: _config, tokenStore: tokens);
  addTearDown(client.dispose);
  final groups = _Groups(client);
  final notifications = _Notifications(client);
  final realtime = RealtimeService(config: _config, tokenStore: tokens);
  addTearDown(realtime.dispose);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        appConfigInitialProvider.overrideWithValue(_config),
        appConfigBundleProvider.overrideWithValue(
          const AppConfigBundle(defaults: _config, presets: []),
        ),
        tokenStoreProvider.overrideWithValue(tokens),
        groupsApiProvider.overrideWithValue(groups),
        notificationsApiProvider.overrideWithValue(notifications),
        realtimeServiceProvider.overrideWithValue(realtime),
      ],
      child: MaterialApp(
        locale: Locale(language),
        supportedLocales: AppLocalizations.supported,
        localizationsDelegates: const [
          AppLocalizationsDelegate(),
          ...GlobalMaterialLocalizations.delegates,
        ],
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(
            textScaler: const TextScaler.linear(2),
            disableAnimations: true,
          ),
          child: child!,
        ),
        home: home,
      ),
    ),
  );
  await tester.pump();
  if (settle) await tester.pumpAndSettle();
  final context = tester.element(find.byType(Scaffold).first);
  expect(MediaQuery.textScalerOf(context).scale(16), 32);
  expect(AppMotion.reduced(context), isTrue);
  return (groups: groups, notifications: notifications);
}

const _config = AppConfig(
  apiBaseUrl: 'https://example.test',
  storageBaseUrl: 'https://example.test',
  wsBaseUrl: 'wss://example.test',
);

class _Tokens extends TokenStore {
  @override
  Future<TokenPair?> read() async => null;
}

V2Group _group(String slug) => V2Group.fromJson({
  'group_id': slug == 'cats' ? 1 : 2,
  'slug': slug,
  'name': slug,
  'privacy': 'public',
  'is_active': 1,
  'membership': {'is_member': true, 'role': 'owner', 'status': 'active'},
});

class _Groups extends GroupsApi {
  _Groups(super.client);
  final delayed = Completer<V2Group>();
  final memberReads = <int>[];

  @override
  Future<V2Group> getGroup(String slug) async =>
      slug == 'delayed' ? await delayed.future : _group(slug);

  @override
  Future<PagedResult<V2GroupMember>> members(
    int groupId, {
    int page = 1,
    int size = 30,
    String? role,
  }) async {
    memberReads.add(groupId);
    return PagedResult(
      items: [
        for (final id in [7, 8])
          V2GroupMember.fromJson({
            'member_id': id,
            'user': {'user_id': id, 'username': 'member$id'},
            'role': 'moderator',
            'status': id == 7 ? 'pending' : 'active',
          }),
      ],
    );
  }

  @override
  Future<V2GroupNotificationPreference> getNotificationPreference(
    int groupId,
  ) async => V2GroupNotificationPreference(
    userId: 1,
    groupId: groupId,
    isEnabled: true,
    updatedAt: '',
  );
}

class _Notifications extends NotificationsApi {
  _Notifications(super.client);
  List<int> marked = [];

  @override
  Future<int> unreadCount() async => marked.isEmpty ? 1 : 0;

  @override
  Future<void> markRead(List<int> ids) async => marked = ids;

  @override
  Future<PagedResult<V2Notification>> list({
    int page = 1,
    int size = 20,
    String? type,
    bool? unreadOnly,
    bool showDeleted = false,
  }) async => PagedResult(
    items: [
      if (!showDeleted)
        V2Notification.fromJson({
          'notification_id': 7,
          'type': 'mention',
          'title': 'Title',
          'message': 'Hello',
          'is_read': marked.isEmpty ? 0 : 1,
          'actor': {'user_id': 1, 'username': 'cat'},
          'created_at': '2026-05-24T00:00:00.000Z',
        }),
    ],
  );
}
