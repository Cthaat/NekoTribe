import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:nekotribe/features/notifications/data/unread_summary.dart';
import 'package:nekotribe/features/notifications/presentation/unread_summary_controller.dart';
import 'package:nekotribe/features/realtime/data/realtime_service.dart';

import '../features/realtime_session_ownership_test.dart'
    show Channel, Store, config;

Map<String, Object?> fixtureCounts(List<int> counts) => {
  for (final category in UnreadCategory.values)
    category.field: counts[category.index],
  'updated_at': '2099-01-01T00:00:00.000Z',
};

UnreadSummary decodeFixture(Map<String, Object?> data) =>
    UnreadSummary.fromEnvelope({
      'code': 200,
      'message': 'OK',
      'data': data,
      'meta': null,
    });

final previousUnread = decodeFixture(fixtureCounts([5, 2, 3, 2, 1, 4]));
final currentUnread = decodeFixture(fixtureCounts([1, 0, 2, 0, 0, 0]));

class UnreadSummaryFixture {
  UnreadSummaryFixture(this.store) {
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
