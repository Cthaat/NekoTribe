import '../../../core/network/api_client.dart';

const unreadSummaryEnabled = bool.fromEnvironment(
  'NEKOTRIBE_UNREAD_SUMMARY',
  defaultValue: true,
);

enum UnreadCategory {
  notifications('notifications_unread', 'tab.notifications'),
  direct('dm_unread', 'chat.direct'),
  channels('channel_unread', 'unread.channels'),
  mentions('mentions_unread', 'notification.tab.mentions'),
  invites('group_invites_pending', 'unread.invites'),
  moderation('moderation_pending', 'unread.moderation');

  const UnreadCategory(this.field, this.label);
  final String field;
  final String label;
}

class UnreadSummary {
  const UnreadSummary._(this.counts, this.updatedAt);

  final Map<UnreadCategory, int> counts;
  final DateTime updatedAt;

  static final _utcMillis = RegExp(
    r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$',
  );

  factory UnreadSummary.fromEnvelope(Object? envelope) {
    if (envelope
        case {
              'code': 200,
              'message': String(),
              'meta': null,
              'data': Map<String, dynamic> data,
            } &&
            final Map body
        when body.length == 4 &&
            data.length == UnreadCategory.values.length + 1) {
      final stamp = data['updated_at'];
      if (stamp is String && _utcMillis.hasMatch(stamp)) {
        final time = DateTime.tryParse(stamp);
        if (time != null && time.toIso8601String() == stamp) {
          final counts = <UnreadCategory, int>{};
          for (final category in UnreadCategory.values) {
            final count = data[category.field];
            if (count is! int || count < 0) {
              throw const FormatException('Invalid unread count');
            }
            counts[category] = count;
          }
          return UnreadSummary._(Map.unmodifiable(counts), time);
        }
      }
    }
    throw const FormatException('Invalid unread summary');
  }
}

Future<UnreadSummary> fetchUnreadSummary(ApiClient client) async {
  late UnreadSummary sample;
  await client.request<void>(
    '/api/v2/sync/unread-summary',
    headers: const {'Accept': 'application/json'},
    validateSuccessEnvelope: (envelope) =>
        sample = UnreadSummary.fromEnvelope(envelope),
    decode: (_) {},
  );
  return sample;
}

bool isUnreadSummaryHint(Map<String, dynamic> event) {
  if (event case {
    'type': 'unread_summary_invalidated',
    'timestamp': int timestamp,
    'data': {'server_id': String server} && final Map data,
  }) {
    return event.length == 3 &&
        data.length == 1 &&
        server.trim().isNotEmpty &&
        timestamp >= 0 &&
        timestamp <= 9007199254740991;
  }
  return false;
}
