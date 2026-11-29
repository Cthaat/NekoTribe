import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/features/notifications/data/unread_summary.dart';

import '../helpers/unread_summary_fixture.dart';
import 'realtime_session_ownership_test.dart' show Store;

const _hint = {
  'type': 'unread_summary_invalidated',
  'data': {'server_id': 'a'},
  'timestamp': 1,
};

void main() {
  testWidgets(
    'background suspends reconciliation and resume restores foreground TTL',
    (tester) async {
      final session = UnreadSummaryFixture(Store());
      try {
        await tester.pump();
        session.controller.didChangeAppLifecycleState(AppLifecycleState.paused);
        session.requests.single.complete(previousUnread);
        await tester.pump(const Duration(seconds: 10));
        expect(session.requests, hasLength(1));
        expect(session.controller.state.asData, isNull);
        session.controller.didChangeAppLifecycleState(
          AppLifecycleState.resumed,
        );
        await tester.pump();
        expect(session.requests, hasLength(2));
        // A clock ahead of the client still uses the local five-second bound.
        session.requests.last.complete(currentUnread);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 4999));
        expect(session.requests, hasLength(2));
        await tester.pump(const Duration(milliseconds: 1));
        expect(session.requests, hasLength(3));
      } finally {
        await session.dispose();
      }
    },
  );

  test('requires a complete sample and a count-free invalidation hint', () {
    expect(previousUnread.counts.values, [5, 2, 3, 2, 1, 4]);
    for (final field in UnreadCategory.values) {
      expect(
        () => decodeFixture(
          fixtureCounts([1, 2, 3, 4, 5, 6])..remove(field.field),
        ),
        throwsFormatException,
      );
      expect(
        () => decodeFixture(
          fixtureCounts([1, 2, 3, 4, 5, 6])..[field.field] = -1,
        ),
        throwsFormatException,
      );
    }
    expect(isUnreadSummaryHint(_hint), isTrue);
    expect(
      isUnreadSummaryHint({
        ..._hint,
        'data': {'server_id': 'a', 'dm_unread': 1},
      }),
      isFalse,
    );
  });

  testWidgets('coalesces three hints and replaces all six counters', (
    tester,
  ) async {
    final session = UnreadSummaryFixture(Store());
    try {
      await tester.pump();
      final channel = session.channels.single;
      for (var i = 0; i < 3; i++) {
        channel.controller.add(jsonEncode(_hint));
      }
      await tester.pump();
      expect(session.requests, hasLength(1));
      session.requests.first.complete(previousUnread);
      await tester.pump();
      expect(session.controller.state.asData, isNull);
      expect(session.requests, hasLength(2));
      session.requests.last.complete(currentUnread);
      await tester.pump();
      final counts = session.controller.state.requireValue.counts.values;
      expect(counts, [1, 0, 2, 0, 0, 0]);
    } finally {
      await session.dispose();
    }
  });

  for (final fails in [false, true]) {
    testWidgets('retired socket ignores HTTP during backoff (error=$fails)', (
      tester,
    ) async {
      final session = UnreadSummaryFixture(Store());
      try {
        await tester.pump();
        final old = session.requests.single;
        session.channels.single.controller.addError(
          StateError('transport lost'),
        );
        await tester.pump();
        if (fails) {
          old.completeError(StateError('old connection 503'));
        } else {
          old.complete(previousUnread);
        }
        await tester.pump();
        expect(session.channels, hasLength(1));
        expect(session.controller.state.isLoading, isTrue);
        expect(session.requests, hasLength(2));
        session.requests.last.complete(currentUnread);
        await tester.pump();
        expect(session.controller.state.requireValue, currentUnread);
        await tester.pump(const Duration(seconds: 1));
        expect(session.channels, hasLength(2));
      } finally {
        await session.dispose();
      }
    });
  }

  testWidgets(
    'socket replacement reconciles and preserves current-owner revocation receipts',
    (tester) async {
      final session = UnreadSummaryFixture(Store());
      try {
        await tester.pump();
        session.requests.single.complete(previousUnread);
        await tester.pump();
        expect(session.controller.state.requireValue, previousUnread);
        final revoked = session.controller.capturePermissionChange();
        final oldSocket = session.channels.single;
        unawaited(session.controller.refresh());
        final disconnectedRequest = session.requests.last;
        await session.service.disconnect();
        await session.service.connect();
        expect(session.requests, hasLength(3));
        final obsolete = session.requests.last;
        revoked();
        expect(session.controller.state.asData, isNull);
        session.requests.last.completeError(StateError('503'));
        await tester.pump();
        obsolete.complete(previousUnread);
        await tester.pump();
        expect(session.controller.state.hasError, isTrue);
        expect(session.controller.state.asData, isNull);
        unawaited(session.controller.refresh());
        session.requests.last.complete(currentUnread);
        await tester.pump();
        disconnectedRequest.completeError(StateError('old connection'));
        oldSocket.controller.add(jsonEncode(_hint));
        await tester.pump();
        expect(session.requests, hasLength(5));
        expect(session.controller.state.requireValue, currentUnread);
      } finally {
        await session.dispose();
      }
    },
  );

  testWidgets('account round trip drops old HTTP results and socket frames', (
    tester,
  ) async {
    final session = UnreadSummaryFixture(Store());
    try {
      await tester.pump();
      session.requests.single.complete(previousUnread);
      await tester.pump();
      unawaited(session.controller.refresh());
      final oldA = session.requests.last;
      final oldPermission = session.controller.capturePermissionChange();
      for (var i = 0; i < 2; i++) {
        final transition = session.store.runSessionChange((_) async {});
        expect(session.controller.state.asData, isNull);
        await transition;
        await tester.pump();
      }
      expect(session.requests, hasLength(4));
      session.requests.last.complete(currentUnread);
      await tester.pump();
      oldA.complete(previousUnread);
      session.requests[2].completeError(StateError('old B 503'));
      oldPermission();
      for (final channel in session.channels.take(2)) {
        channel.controller.add(jsonEncode(_hint));
      }
      await tester.pump();
      expect(session.requests, hasLength(4));
      expect(session.controller.state.requireValue, currentUnread);
    } finally {
      await session.dispose();
    }
  });

  testWidgets(
    'switching the backend retires the old HTTP client for the same account',
    (tester) async {
      final store = Store();
      final old = UnreadSummaryFixture(store);
      UnreadSummaryFixture? next;
      try {
        await tester.pump();
        old.requests.single.complete(previousUnread);
        await tester.pump();
        unawaited(old.controller.refresh());
        await store.switchEndpoint(() {});
        expect(old.controller.state.asData, isNull);
        next = UnreadSummaryFixture(store);
        await tester.pump();
        expect(next.controller.state.asData, isNull);
        next.requests.single.complete(currentUnread);
        await tester.pump();
        old.requests.last.completeError(StateError('old backend 503'));
        await tester.pump();
        expect(old.requests, hasLength(2));
        expect(old.channels, hasLength(1));
        expect(next.controller.state.requireValue, currentUnread);
      } finally {
        await next?.dispose();
        await old.dispose();
      }
    },
  );
}
