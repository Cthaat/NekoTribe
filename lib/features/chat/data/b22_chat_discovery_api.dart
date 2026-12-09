import 'dart:convert';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/chat_models.dart';

const bool kB22ChatDiscoveryEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B22_CLIENT_ENABLED',
  defaultValue: false,
);

const int b22MaxSafeId = 9007199254740991;
const int b22SearchQueryMaxBytes = 400;
const int b22DefaultLimit = 20;
const int b22MaxLimit = 50;

final RegExp b22MicrosecondUtcRegex = RegExp(
  r'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$',
);
final RegExp b22LowercaseUuidRegex = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
);

enum B22ChatSearchScope {
  all('all'),
  channel('channel'),
  direct('direct');

  const B22ChatSearchScope(this.wire);
  final String wire;
}

enum B22ChatSearchKind {
  channel('channel'),
  direct('direct');

  const B22ChatSearchKind(this.wire);
  final String wire;

  static B22ChatSearchKind parse(Object? raw) {
    return switch (raw) {
      'channel' => B22ChatSearchKind.channel,
      'direct' => B22ChatSearchKind.direct,
      _ => throw const FormatException('Invalid B2.2 search kind'),
    };
  }
}

enum B22CallDirection {
  incoming('incoming'),
  outgoing('outgoing');

  const B22CallDirection(this.wire);
  final String wire;

  static B22CallDirection parse(Object? raw) {
    return switch (raw) {
      'incoming' => B22CallDirection.incoming,
      'outgoing' => B22CallDirection.outgoing,
      _ => throw const FormatException('Invalid call direction'),
    };
  }
}

enum B22CallMode {
  voice('voice'),
  video('video');

  const B22CallMode(this.wire);
  final String wire;

  static B22CallMode parse(Object? raw) {
    return switch (raw) {
      'voice' => B22CallMode.voice,
      'video' => B22CallMode.video,
      _ => throw const FormatException('Invalid call mode'),
    };
  }
}

enum B22CallOutcome {
  completed('completed'),
  declined('declined'),
  canceled('canceled'),
  missed('missed'),
  disconnected('disconnected');

  const B22CallOutcome(this.wire);
  final String wire;

  static B22CallOutcome parse(Object? raw) {
    return switch (raw) {
      'completed' => B22CallOutcome.completed,
      'declined' => B22CallOutcome.declined,
      'canceled' => B22CallOutcome.canceled,
      'missed' => B22CallOutcome.missed,
      'disconnected' => B22CallOutcome.disconnected,
      _ => throw const FormatException('Invalid call outcome'),
    };
  }
}

class B22GlobalSearchCursor {
  const B22GlobalSearchCursor({
    required this.beforeAt,
    required this.beforeKind,
    required this.beforeId,
  });

  final String beforeAt;
  final B22ChatSearchKind beforeKind;
  final int beforeId;

  factory B22GlobalSearchCursor.fromJson(Map<String, dynamic> json) {
    final beforeAt = _requireMicrosecondUtc(json['before_at']);
    final beforeKind = B22ChatSearchKind.parse(json['before_kind']);
    final beforeId = _requireSafeId(json['before_id']);
    return B22GlobalSearchCursor(
      beforeAt: beforeAt,
      beforeKind: beforeKind,
      beforeId: beforeId,
    );
  }
}

class B22GlobalSearchHit {
  const B22GlobalSearchHit({
    required this.kind,
    required this.messageId,
    required this.conversationId,
    required this.channelId,
    required this.senderId,
    required this.content,
    required this.createdAt,
  });

  final B22ChatSearchKind kind;
  final int messageId;
  final int? conversationId;
  final int? channelId;
  final int senderId;
  final String? content;
  final String createdAt;

  static const _allowedKeys = {
    'kind',
    'message_id',
    'conversation_id',
    'channel_id',
    'sender_id',
    'content',
    'created_at',
  };

  factory B22GlobalSearchHit.fromJson(Map<String, dynamic> json) {
    for (final key in json.keys) {
      if (!_allowedKeys.contains(key)) {
        throw FormatException('Unexpected search hit key: $key');
      }
    }
    final kind = B22ChatSearchKind.parse(json['kind']);
    final messageId = _requireSafeId(json['message_id']);
    final senderId = _requireSafeId(json['sender_id']);
    final rawConv = json['conversation_id'];
    final rawChan = json['channel_id'];
    int? conversationId;
    int? channelId;
    if (kind == B22ChatSearchKind.channel) {
      if (rawConv != null) {
        throw const FormatException('channel hit must have null conversation_id');
      }
      channelId = _requireSafeId(rawChan);
    } else {
      if (rawChan != null) {
        throw const FormatException('direct hit must have null channel_id');
      }
      conversationId = _requireSafeId(rawConv);
    }
    final rawContent = json['content'];
    if (rawContent != null && rawContent is! String) {
      throw const FormatException('Invalid search hit content');
    }
    final createdAt = _requireMicrosecondUtc(json['created_at']);
    return B22GlobalSearchHit(
      kind: kind,
      messageId: messageId,
      conversationId: conversationId,
      channelId: channelId,
      senderId: senderId,
      content: rawContent as String?,
      createdAt: createdAt,
    );
  }
}

class B22GlobalSearchResult {
  const B22GlobalSearchResult({
    required this.items,
    required this.hasNext,
    required this.nextBefore,
  });

  final List<B22GlobalSearchHit> items;
  final bool hasNext;
  final B22GlobalSearchCursor? nextBefore;
}

class B22ThreadCursor {
  const B22ThreadCursor({
    required this.beforeAt,
    required this.beforeId,
  });

  final String beforeAt;
  final int beforeId;

  factory B22ThreadCursor.fromJson(Map<String, dynamic> json) {
    return B22ThreadCursor(
      beforeAt: _requireMicrosecondUtc(json['before_at']),
      beforeId: _requireSafeId(json['before_id']),
    );
  }
}

class B22ThreadResult {
  const B22ThreadResult({
    required this.root,
    required this.replies,
    required this.hasNext,
    required this.nextBefore,
  });

  final V2ChatMessage root;
  final List<V2ChatMessage> replies;
  final bool hasNext;
  final B22ThreadCursor? nextBefore;
}

class B22OwnCallHistoryCursor {
  const B22OwnCallHistoryCursor({
    required this.beforeAt,
    required this.beforeCallId,
  });

  final String beforeAt;
  final String beforeCallId;

  factory B22OwnCallHistoryCursor.fromJson(Map<String, dynamic> json) {
    return B22OwnCallHistoryCursor(
      beforeAt: _requireMicrosecondUtc(json['before_at']),
      beforeCallId: _requireUuid(json['before_call_id']),
    );
  }
}

class B22OwnCallHistoryEntry {
  const B22OwnCallHistoryEntry({
    required this.callId,
    required this.conversationId,
    required this.peerId,
    required this.direction,
    required this.mode,
    required this.outcome,
    required this.invitedAt,
    required this.answeredAt,
    required this.endedAt,
  });

  final String callId;
  final int conversationId;
  final int peerId;
  final B22CallDirection direction;
  final B22CallMode mode;
  final B22CallOutcome outcome;
  final String invitedAt;
  final String? answeredAt;
  final String endedAt;

  static const _allowedKeys = {
    'call_id',
    'conversation_id',
    'peer_id',
    'direction',
    'mode',
    'outcome',
    'invited_at',
    'answered_at',
    'ended_at',
  };

  factory B22OwnCallHistoryEntry.fromJson(Map<String, dynamic> json) {
    for (final key in json.keys) {
      if (!_allowedKeys.contains(key)) {
        throw FormatException('Unexpected call history key: $key');
      }
    }
    return B22OwnCallHistoryEntry(
      callId: _requireUuid(json['call_id']),
      conversationId: _requireSafeId(json['conversation_id']),
      peerId: _requireSafeId(json['peer_id']),
      direction: B22CallDirection.parse(json['direction']),
      mode: B22CallMode.parse(json['mode']),
      outcome: B22CallOutcome.parse(json['outcome']),
      invitedAt: _requireIsoTimestamp(json['invited_at']),
      answeredAt: json['answered_at'] == null
          ? null
          : _requireIsoTimestamp(json['answered_at']),
      endedAt: _requireIsoTimestamp(json['ended_at']),
    );
  }
}

class B22OwnCallHistoryResult {
  const B22OwnCallHistoryResult({
    required this.items,
    required this.hasNext,
    required this.nextBefore,
  });

  final List<B22OwnCallHistoryEntry> items;
  final bool hasNext;
  final B22OwnCallHistoryCursor? nextBefore;
}

int _requireSafeId(Object? raw) {
  if (raw is! int || raw < 1 || raw > b22MaxSafeId) {
    throw FormatException('Invalid safe integer id: $raw');
  }
  return raw;
}

int _requireLimit(int limit) {
  if (limit < 1 || limit > b22MaxLimit) {
    throw RangeError.range(limit, 1, b22MaxLimit, 'limit');
  }
  return limit;
}

String _requireMicrosecondUtc(Object? raw) {
  if (raw is! String || !b22MicrosecondUtcRegex.hasMatch(raw)) {
    throw FormatException('Invalid microsecond UTC cursor timestamp: $raw');
  }
  return raw;
}

String _requireIsoTimestamp(Object? raw) {
  if (raw is! String || raw.trim().isEmpty || DateTime.tryParse(raw) == null) {
    throw FormatException('Invalid RFC3339 timestamp: $raw');
  }
  return raw.trim();
}

String _requireUuid(Object? raw) {
  if (raw is! String || !b22LowercaseUuidRegex.hasMatch(raw)) {
    throw FormatException('Invalid lowercase UUID: $raw');
  }
  return raw;
}

class B22ChatDiscoveryApi {
  B22ChatDiscoveryApi(this._client);

  final ApiClient _client;

  static bool isUnavailableError(Object error) {
    return error is ApiException &&
        (error.statusCode == 404 ||
            error.statusCode == 503 ||
            error.code == 40401 ||
            error.code == 50301);
  }

  static Map<String, dynamic> buildSearchQuery({
    required String q,
    B22ChatSearchScope scope = B22ChatSearchScope.all,
    int? senderId,
    DateTime? startAt,
    DateTime? endAt,
    int limit = b22DefaultLimit,
    B22GlobalSearchCursor? cursor,
  }) {
    final trimmed = q.trim();
    final bytes = utf8.encode(trimmed).length;
    if (trimmed.isEmpty || bytes > b22SearchQueryMaxBytes) {
      throw ArgumentError.value(q, 'q', 'Must be 1..400 UTF-8 bytes');
    }
    if (senderId != null) _requireSafeId(senderId);
    _requireLimit(limit);
    if (startAt != null && endAt != null && !startAt.isBefore(endAt)) {
      throw ArgumentError('startAt must be before endAt');
    }
    return <String, dynamic>{
      'q': trimmed,
      'scope': scope.wire,
      if (senderId != null) 'sender_id': senderId,
      if (startAt != null) 'start_at': startAt.toUtc().toIso8601String(),
      if (endAt != null) 'end_at': endAt.toUtc().toIso8601String(),
      'limit': limit,
      if (cursor != null) ...{
        'before_at': _requireMicrosecondUtc(cursor.beforeAt),
        'before_kind': cursor.beforeKind.wire,
        'before_id': _requireSafeId(cursor.beforeId),
      },
    };
  }

  static B22GlobalSearchResult parseSearchEnvelope(Object? envelope) {
    final env = toMap(envelope);
    final rawData = env['data'];
    if (rawData is! List) {
      throw const FormatException('Expected list in search response data');
    }
    final meta = toMap(env['meta']);
    final hasNext = meta['has_next'];
    if (hasNext is! bool) {
      throw const FormatException('Expected boolean meta.has_next');
    }
    final rawNext = meta['next_before'];
    final nextBefore = rawNext == null
        ? null
        : B22GlobalSearchCursor.fromJson(toMap(rawNext));
    return B22GlobalSearchResult(
      items: rawData
          .map((item) => B22GlobalSearchHit.fromJson(toMap(item)))
          .toList(growable: false),
      hasNext: hasNext,
      nextBefore: nextBefore,
    );
  }

  static B22ThreadResult parseThreadEnvelope(Object? envelope) {
    final env = toMap(envelope);
    final data = toMap(env['data']);
    final rootMap = toMap(data['root']);
    final rawReplies = data['replies'];
    if (rawReplies is! List) {
      throw const FormatException('Expected list in thread data.replies');
    }
    final meta = toMap(env['meta']);
    final hasNext = meta['has_next'];
    if (hasNext is! bool) {
      throw const FormatException('Expected boolean meta.has_next');
    }
    final rawNext = meta['next_before'];
    final nextBefore = rawNext == null
        ? null
        : B22ThreadCursor.fromJson(toMap(rawNext));
    return B22ThreadResult(
      root: V2ChatMessage.fromJson(rootMap),
      replies: rawReplies
          .map((item) => V2ChatMessage.fromJson(toMap(item)))
          .toList(growable: false),
      hasNext: hasNext,
      nextBefore: nextBefore,
    );
  }

  static B22OwnCallHistoryResult parseCallHistoryEnvelope(Object? envelope) {
    final env = toMap(envelope);
    final rawData = env['data'];
    if (rawData is! List) {
      throw const FormatException('Expected list in call history data');
    }
    final meta = toMap(env['meta']);
    final hasNext = meta['has_next'];
    if (hasNext is! bool) {
      throw const FormatException('Expected boolean meta.has_next');
    }
    final rawNext = meta['next_before'];
    final nextBefore = rawNext == null
        ? null
        : B22OwnCallHistoryCursor.fromJson(toMap(rawNext));
    return B22OwnCallHistoryResult(
      items: rawData
          .map((item) => B22OwnCallHistoryEntry.fromJson(toMap(item)))
          .toList(growable: false),
      hasNext: hasNext,
      nextBefore: nextBefore,
    );
  }

  Future<B22GlobalSearchResult> searchGlobal({
    required String q,
    B22ChatSearchScope scope = B22ChatSearchScope.all,
    int? senderId,
    DateTime? startAt,
    DateTime? endAt,
    int limit = b22DefaultLimit,
    B22GlobalSearchCursor? cursor,
    CancelToken? cancelToken,
  }) async {
    final query = buildSearchQuery(
      q: q,
      scope: scope,
      senderId: senderId,
      startAt: startAt,
      endAt: endAt,
      limit: limit,
      cursor: cursor,
    );
    B22GlobalSearchResult? parsed;
    await _client.request<dynamic>(
      '${ApiPaths.chatMessages}/search',
      query: query,
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = parseSearchEnvelope(envelope);
      },
    );
    return parsed!;
  }

  Future<B22ThreadResult> listChannelMessageThread({
    required int channelId,
    required int messageId,
    int limit = b22DefaultLimit,
    B22ThreadCursor? cursor,
    CancelToken? cancelToken,
  }) async {
    _requireSafeId(channelId);
    _requireSafeId(messageId);
    _requireLimit(limit);
    final query = <String, dynamic>{
      'limit': limit,
      if (cursor != null) ...{
        'before_at': _requireMicrosecondUtc(cursor.beforeAt),
        'before_id': _requireSafeId(cursor.beforeId),
      },
    };
    B22ThreadResult? parsed;
    await _client.request<dynamic>(
      '${ApiPaths.chatChannels}/$channelId/messages/$messageId/thread',
      query: query,
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = parseThreadEnvelope(envelope);
      },
    );
    return parsed!;
  }

  Future<V2ChatMessage> sendThreadReply({
    required int channelId,
    required int threadRootId,
    required String content,
    List<int> mediaIds = const [],
    CancelToken? cancelToken,
  }) {
    _requireSafeId(channelId);
    _requireSafeId(threadRootId);
    final trimmed = content.trim();
    if (trimmed.isEmpty && mediaIds.isEmpty) {
      throw ArgumentError.value(content, 'content', 'Reply cannot be empty');
    }
    return _client.requestData<V2ChatMessage>(
      '${ApiPaths.chatChannels}/$channelId/messages',
      method: 'POST',
      cancelToken: cancelToken,
      data: <String, dynamic>{
        'content': trimmed,
        'thread_root_id': threadRootId,
        if (mediaIds.isNotEmpty) 'media_ids': mediaIds,
      },
      decode: (data) => V2ChatMessage.fromJson(toMap(data)),
    );
  }

  Future<B22OwnCallHistoryResult> listOwnCallHistory({
    int limit = b22DefaultLimit,
    B22OwnCallHistoryCursor? cursor,
    CancelToken? cancelToken,
  }) async {
    _requireLimit(limit);
    final query = <String, dynamic>{
      'limit': limit,
      if (cursor != null) ...{
        'before_at': _requireMicrosecondUtc(cursor.beforeAt),
        'before_call_id': _requireUuid(cursor.beforeCallId),
      },
    };
    B22OwnCallHistoryResult? parsed;
    await _client.request<dynamic>(
      '/api/v2/calls/history',
      query: query,
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = parseCallHistoryEnvelope(envelope);
      },
    );
    return parsed!;
  }
}
