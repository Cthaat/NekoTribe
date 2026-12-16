// B2.2 聊天发现与扩展能力 API 客户端及响应契约模型。
// 覆盖跨频道/私信全局消息搜索、频道消息子话题（Thread）查询与回复、个人通话历史分页查询。
// 所有响应均采用严格白名单字段与格式校验，供全局搜索、子话题与通话记录弹窗等展示层调用。

import 'dart:convert';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/chat_models.dart';

/// 客户端是否默认启用 B2.2 聊天发现功能的编译期开关。
const bool kB22ChatDiscoveryEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B22_CLIENT_ENABLED',
  defaultValue: true,
);

/// JS/JSON 兼容的最大安全正整数 ID 上限（2^53 - 1）。
const int b22MaxSafeId = 9007199254740991;
/// 全局搜索查询关键词允许的最大 UTF-8 字节数。
const int b22SearchQueryMaxBytes = 400;
/// B2.2 各类游标分页接口的默认单页条数。
const int b22DefaultLimit = 20;
/// B2.2 各类游标分页接口允许的最大单页条数。
const int b22MaxLimit = 50;

/// 游标使用的微秒精度 UTC 时间戳正则（`YYYY-MM-DDTHH:MM:SS.ffffffZ`）。
final RegExp b22MicrosecondUtcRegex = RegExp(
  r'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$',
);
/// 标准小写 UUID 格式正则，用于校验通话 ID 及通话历史游标。
final RegExp b22LowercaseUuidRegex = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
);

/// 全局消息搜索的检索范围（全部、仅频道、仅私信）。
enum B22ChatSearchScope {
  all('all'),
  channel('channel'),
  direct('direct');

  const B22ChatSearchScope(this.wire);
  /// 传递给后端接口的协议字符串值。
  final String wire;
}

/// 全局搜索单条命中记录所属的会话类别（频道或私信）。
enum B22ChatSearchKind {
  channel('channel'),
  direct('direct');

  const B22ChatSearchKind(this.wire);
  /// 协议层对应的类型标识。
  final String wire;

  /// 严格解析命中类型，遇到未知值直接抛出 `FormatException`。
  static B22ChatSearchKind parse(Object? raw) {
    return switch (raw) {
      'channel' => B22ChatSearchKind.channel,
      'direct' => B22ChatSearchKind.direct,
      _ => throw const FormatException('Invalid B2.2 search kind'),
    };
  }
}

/// 通话历史记录中的呼叫方向（呼入 / 呼出）。
enum B22CallDirection {
  incoming('incoming'),
  outgoing('outgoing');

  const B22CallDirection(this.wire);
  final String wire;

  /// 严格解析呼叫方向，非法值抛出 `FormatException`。
  static B22CallDirection parse(Object? raw) {
    return switch (raw) {
      'incoming' => B22CallDirection.incoming,
      'outgoing' => B22CallDirection.outgoing,
      _ => throw const FormatException('Invalid call direction'),
    };
  }
}

/// 通话媒体模式（语音 / 视频）。
enum B22CallMode {
  voice('voice'),
  video('video');

  const B22CallMode(this.wire);
  final String wire;

  /// 严格解析通话模式，非法值抛出 `FormatException`。
  static B22CallMode parse(Object? raw) {
    return switch (raw) {
      'voice' => B22CallMode.voice,
      'video' => B22CallMode.video,
      _ => throw const FormatException('Invalid call mode'),
    };
  }
}

/// 通话最终结果状态（已接通完成、拒接、取消、未接、异常断开）。
enum B22CallOutcome {
  completed('completed'),
  declined('declined'),
  canceled('canceled'),
  missed('missed'),
  disconnected('disconnected');

  const B22CallOutcome(this.wire);
  final String wire;

  /// 严格解析通话结果枚举，非法值抛出 `FormatException`。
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

/// 全局消息搜索的复合翻页游标，使用 `(beforeAt, beforeKind, beforeId)` 稳定跨表定位。
class B22GlobalSearchCursor {
  const B22GlobalSearchCursor({
    required this.beforeAt,
    required this.beforeKind,
    required this.beforeId,
  });

  final String beforeAt;
  final B22ChatSearchKind beforeKind;
  final int beforeId;

  /// 从响应 `meta.next_before` 解析并校验搜索游标。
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

/// 全局消息搜索的单条命中结果，支持频道消息与私信消息两种来源。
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

  /// 按字段白名单严格反序列化命中记录，并校验 `channel_id` 与 `conversation_id` 的互斥不变量。
  factory B22GlobalSearchHit.fromJson(Map<String, dynamic> json) {
    // 拒绝契约之外的多余字段，及早暴露服务端协议漂移。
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
    // 频道命中必须仅携带 channel_id，私信命中必须仅携带 conversation_id。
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

/// 全局消息搜索的单页返回结果及下一页游标信息。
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

/// 频道子话题（Thread）回复列表的游标定位结构。
class B22ThreadCursor {
  const B22ThreadCursor({
    required this.beforeAt,
    required this.beforeId,
  });

  final String beforeAt;
  final int beforeId;

  /// 解析并校验子话题翻页游标。
  factory B22ThreadCursor.fromJson(Map<String, dynamic> json) {
    return B22ThreadCursor(
      beforeAt: _requireMicrosecondUtc(json['before_at']),
      beforeId: _requireSafeId(json['before_id']),
    );
  }
}

/// 频道子话题查询结果，包含根消息、当前页回复列表与下一页游标。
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

/// 个人通话历史分页游标，通过 `(beforeAt, beforeCallId)` 消除同一时刻并列歧义。
class B22OwnCallHistoryCursor {
  const B22OwnCallHistoryCursor({
    required this.beforeAt,
    required this.beforeCallId,
  });

  final String beforeAt;
  final String beforeCallId;

  /// 解析并校验通话历史翻页游标。
  factory B22OwnCallHistoryCursor.fromJson(Map<String, dynamic> json) {
    return B22OwnCallHistoryCursor(
      beforeAt: _requireMicrosecondUtc(json['before_at']),
      beforeCallId: _requireUuid(json['before_call_id']),
    );
  }
}

/// 个人通话历史的单条记录模型，未接通时 `answeredAt` 为空。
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

  /// 按字段白名单严格解析通话历史条目，校验 UUID、安全 ID 与 RFC3339 时间戳。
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

/// 个人通话历史单页返回结果。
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

/// 校验字段为 `1..b22MaxSafeId` 范围内的安全正整数 ID。
int _requireSafeId(Object? raw) {
  if (raw is! int || raw < 1 || raw > b22MaxSafeId) {
    throw FormatException('Invalid safe integer id: $raw');
  }
  return raw;
}

/// 校验分页 `limit` 落在 `[1, b22MaxLimit]` 合法区间内。
int _requireLimit(int limit) {
  if (limit < 1 || limit > b22MaxLimit) {
    throw RangeError.range(limit, 1, b22MaxLimit, 'limit');
  }
  return limit;
}

/// 校验游标时间戳严格满足微秒精度 UTC 字符串格式。
String _requireMicrosecondUtc(Object? raw) {
  if (raw is! String || !b22MicrosecondUtcRegex.hasMatch(raw)) {
    throw FormatException('Invalid microsecond UTC cursor timestamp: $raw');
  }
  return raw;
}

/// 校验通用 RFC3339/ISO-8601 时间字符串并返回去除首尾空白后的文本。
String _requireIsoTimestamp(Object? raw) {
  if (raw is! String || raw.trim().isEmpty || DateTime.tryParse(raw) == null) {
    throw FormatException('Invalid RFC3339 timestamp: $raw');
  }
  return raw.trim();
}

/// 校验标识为标准小写 UUID 字符串。
String _requireUuid(Object? raw) {
  if (raw is! String || !b22LowercaseUuidRegex.hasMatch(raw)) {
    throw FormatException('Invalid lowercase UUID: $raw');
  }
  return raw;
}

/// B2.2 聊天发现与扩展能力网络接口封装，委托 `ApiClient` 发起请求并执行信封级校验。
class B22ChatDiscoveryApi {
  B22ChatDiscoveryApi(this._client);

  final ApiClient _client;

  /// 判断异常是否属于服务端 B2.2 功能未启用或暂不可用（404/503 或对应业务码）。
  /// 展示层据此区分“功能不可用”降级提示与常规网络错误。
  static bool isUnavailableError(Object error) {
    return error is ApiException &&
        (error.statusCode == 404 ||
            error.statusCode == 503 ||
            error.code == 40401 ||
            error.code == 50301);
  }

  /// 校验入参并构造全局搜索请求 Query 参数表。
  /// 约束：`q` 裁剪后须为 1..400 UTF-8 字节；若同时传入 `startAt` 与 `endAt`，前者必须早于后者。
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

  /// 解析全局搜索接口的完整响应信封，同步校验 `data` 列表与 `meta` 翻页元数据。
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

  /// 解析频道子话题接口的完整响应信封，提取根消息、回复列表及游标状态。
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

  /// 解析个人通话历史接口的完整响应信封，返回条目列表及下一页游标。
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

  /// 执行跨频道/私信全局消息搜索，并在信封校验阶段直接完成反序列化。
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
    // 借由 validateSuccessEnvelope 拿到包含 data 与 meta 的原始信封，避免丢失翻页游标。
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

  /// 查询指定频道消息的子话题详情（根消息 + 游标分页回复列表）。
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

  /// 向指定频道的子话题根消息发送一条回复，允许纯文本、纯媒体或图文混合。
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
    // 文本与媒体不能同时为空。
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

  /// 分页查询当前登录用户自己的通话历史记录。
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
