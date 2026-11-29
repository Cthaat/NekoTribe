import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/features/notifications/data/unread_summary.dart';
import 'package:nekotribe/features/notifications/presentation/unread_summary_controller.dart';
import 'package:nekotribe/features/realtime/data/realtime_service.dart';

import 'realtime_session_ownership_test.dart' show Channel, Store, config;

const _stamp = '2026-11-29T00:00:00.000Z';
const _hint = {
  'type': 'unread_summary_invalidated',
  'data': {'server_id': 'a'},
  'timestamp': 1,
};

Map<String, Object?> _data(List<int> counts) => {
  for (final category in UnreadCategory.values)
    category.field: counts[category.index],
  'updated_at': _stamp,
};

UnreadSummary _decode(Map<String, Object?> data) => UnreadSummary.fromEnvelope({
  'code': 200,
  'message': 'OK',
  'data': data,
  'meta': null,
});

final _old = _decode(_data([5, 2, 3, 2, 1, 4]));
final _fresh = _decode(_data([1, 0, 2, 0, 0, 0]));

class _Session {
  _Session(this.store) {
    service = RealtimeService(
      config: config,
      tokenStore: store,
      channelFactory: (_) {
        final channel = Channel();
        channels.add(channel);
        return channel;
      },
    );
    controller = UnreadSummaryController(
      store: store,
      service: service,
      authenticated: true,
      fetch: () {
        final request = Completer<UnreadSummary>();
        requests.add(request);
        return request.future;
      },
    )..didChangeAppLifecycleState(AppLifecycleState.resumed);
  }
  final Store store;
  final requests = <Completer<UnreadSummary>>[];
  final channels = <Channel>[];
  late final RealtimeService service;
  late final UnreadSummaryController controller;
  Future<void> dispose() async {
    controller.dispose();
    await service.dispose();
  }
}

void main() {
  testWidgets(
    'socket replacement refreshes without a hint and rejects the old reply',
    (tester) async {
      final session = _Session(Store());
      try {
        await tester.pump();
        final old = session.requests.single;
        final oldSocket = session.channels.single;
        await session.service.disconnect();
        await session.service.connect();
        expect(session.requests, hasLength(2));
        session.requests.last.complete(_fresh);
        await tester.pump();
        old.completeError(StateError('old connection'));
        oldSocket.controller.add(jsonEncode(_hint));
        await tester.pump();
        expect(session.requests, hasLength(2));
        expect(session.controller.state.requireValue, _fresh);
      } finally {
        await session.dispose();
      }
    },
  );

  testWidgets(
    'background suspends reconciliation and resume restores foreground TTL',
    (tester) async {
      final session = _Session(Store());
      try {
        await tester.pump();
        session.controller.didChangeAppLifecycleState(AppLifecycleState.paused);
        session.requests.single.complete(_old);
        await tester.pump(const Duration(seconds: 10));
        expect(session.requests, hasLength(1));
        expect(session.controller.state.asData, isNull);
        session.controller.didChangeAppLifecycleState(
          AppLifecycleState.resumed,
        );
        await tester.pump();
        expect(session.requests, hasLength(2));
        // A clock ahead of the client still uses the local five-second bound.
        final ahead = _data([1, 0, 2, 0, 0, 0])
          ..['updated_at'] = '2099-01-01T00:00:00.000Z';
        session.requests.last.complete(_decode(ahead));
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
    expect(_old.counts.values, [5, 2, 3, 2, 1, 4]);
    for (final field in UnreadCategory.values) {
      expect(
        () => _decode(_data([1, 2, 3, 4, 5, 6])..remove(field.field)),
        throwsFormatException,
      );
      expect(
        () => _decode(_data([1, 2, 3, 4, 5, 6])..[field.field] = -1),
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
    final session = _Session(Store());
    try {
      await tester.pump();
      final channel = session.channels.single;
      for (var i = 0; i < 3; i++) {
        channel.controller.add(jsonEncode(_hint));
      }
      await tester.pump();
      expect(session.requests, hasLength(1));
      session.requests.first.complete(_old);
      await tester.pump();
      expect(session.controller.state.asData, isNull);
      expect(session.requests, hasLength(2));
      session.requests.last.complete(_fresh);
      await tester.pump();
      expect(session.controller.state.requireValue.counts.values, [
        1,
        0,
        2,
        0,
        0,
        0,
      ]);
    } finally {
      await session.dispose();
    }
  });

  testWidgets(
    'known revocation hides a previous sample through failed revalidation',
    (tester) async {
      final session = _Session(Store());
      try {
        await tester.pump();
        session.requests.single.complete(_old);
        await tester.pump();
        expect(session.controller.state.requireValue, _old);
        unawaited(session.controller.refresh());
        final obsolete = session.requests.last;
        session.controller.capturePermissionChange()();
        expect(session.controller.state.asData, isNull);
        session.requests.last.completeError(StateError('503'));
        await tester.pump();
        obsolete.complete(_old);
        await tester.pump();
        expect(session.controller.state.hasError, isTrue);
        expect(session.controller.state.asData, isNull);
        unawaited(session.controller.refresh());
        session.requests.last.complete(_fresh);
        await tester.pump();
        expect(session.controller.state.requireValue, _fresh);
      } finally {
        await session.dispose();
      }
    },
  );

  testWidgets('account round trip drops old HTTP results and socket frames', (
    tester,
  ) async {
    final session = _Session(Store());
    try {
      await tester.pump();
      session.requests.single.complete(_old);
      await tester.pump();
      unawaited(session.controller.refresh());
      final oldA = session.requests.last;
      for (var i = 0; i < 2; i++) {
        final transition = session.store.runSessionChange((_) async {});
        expect(session.controller.state.asData, isNull);
        await transition;
        await tester.pump();
      }
      expect(session.requests, hasLength(4));
      session.requests.last.complete(_fresh);
      await tester.pump();
      oldA.complete(_old);
      session.requests[2].completeError(StateError('old B 503'));
      for (final channel in session.channels.take(2)) {
        channel.controller.add(jsonEncode(_hint));
      }
      await tester.pump();
      expect(session.requests, hasLength(4));
      expect(session.controller.state.requireValue, _fresh);
    } finally {
      await session.dispose();
    }
  });

  testWidgets(
    'switching the backend retires the old HTTP client for the same account',
    (tester) async {
      final store = Store();
      final old = _Session(store);
      _Session? next;
      try {
        await tester.pump();
        old.requests.single.complete(_old);
        await tester.pump();
        unawaited(old.controller.refresh());
        await store.switchEndpoint(() {});
        expect(old.controller.state.asData, isNull);
        next = _Session(store);
        await tester.pump();
        expect(next.controller.state.asData, isNull);
        next.requests.single.complete(_fresh);
        await tester.pump();
        old.requests.last.completeError(StateError('old backend 503'));
        await tester.pump();
        expect(old.requests, hasLength(2));
        expect(old.channels, hasLength(1));
        expect(next.controller.state.requireValue, _fresh);
      } finally {
        await next?.dispose();
        await old.dispose();
      }
    },
  );
}
