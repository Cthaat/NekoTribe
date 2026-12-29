import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';

import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';
import 'native_push.dart';

const bool kB31ClientEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B31_CLIENT_ENABLED',
  defaultValue: true,
);

const int b31MaxPushSubscriptions = 10;
const int b31MaxPushEndpointBytes = 2048;
const int b31MaxThreadPosts = 25;
const int b31MaxPostContentChars = 2000;
const int b31MaxListsPerUser = 20;
const int b31MaxListMembers = 200;
const int b31MaxListNameChars = 64;
const int b31MaxListDescChars = 256;

const List<String> b31ExportFormats = ['json', 'markdown', 'zip'];
const List<String> b31PostVisibilities = ['public', 'followers', 'private'];
const List<String> b31ListVisibilities = ['public', 'private'];

const List<String> _blockedPushSuffixes = [
  'localhost',
  'local',
  'internal',
  'home.arpa',
  'onion',
];
final RegExp _b64UrlRegex = RegExp(r'^[A-Za-z0-9_-]+$');
final RegExp _dnsLabelRegex = RegExp(
  r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$',
  caseSensitive: false,
);
final RegExp _numericLabelRegex = RegExp(
  r'^(?:0x[0-9a-f]+|0[0-7]+|\d+)$',
  caseSensitive: false,
);
final RegExp _hhmmRegex = RegExp(r'^([01]\d|2[0-3]):([0-5]\d)$');

enum PushPlatform {
  webPush('web_push'),
  fcm('fcm'),
  apns('apns');

  const PushPlatform(this.wire);
  final String wire;
}

class B31PushSubscription {
  const B31PushSubscription({
    required this.id,
    required this.userId,
    required this.endpoint,
    required this.userAgent,
    required this.createdAt,
    required this.updatedAt,
    this.platform = PushPlatform.webPush,
    this.endpointHash,
    this.hasDeviceToken,
  });

  static final _idPattern = RegExp(r'^[A-Za-z0-9_-]{1,128}$');
  static final _hashPattern = RegExp(r'^[0-9a-f]{64}$');

  final PushPlatform platform;
  final String id;
  final int userId;
  final String endpoint;
  final String? endpointHash;
  final bool? hasDeviceToken;
  final String userAgent;
  final String createdAt;
  final String updatedAt;

  factory B31PushSubscription.fromJson(Map<String, dynamic> json) {
    final platform = switch (json['platform']) {
      null when !json.containsKey('platform') => PushPlatform.webPush,
      'web_push' => PushPlatform.webPush,
      'fcm' => PushPlatform.fcm,
      'apns' => PushPlatform.apns,
      _ => throw const FormatException('Unknown push platform'),
    };
    final id = json['id'];
    final userId = json['userId'];
    if (id is! String || !_idPattern.hasMatch(id) || userId is! int || userId <= 0) {
      throw const FormatException('Invalid push subscription identity');
    }
    final web = platform == PushPlatform.webPush;
    final hash = json['endpointHash'];
    if (hash != null && (hash is! String || !_hashPattern.hasMatch(hash))) {
      throw const FormatException('Invalid push endpoint hash');
    }
    if (!web && (hash != null || json['hasDeviceToken'] != true)) {
      throw const FormatException('Invalid native push receipt');
    }
    // Older servers may return a full URL. Never retain a path or query.
    final origin = web
        ? Uri.parse(B31ClientApi.validatePushEndpoint(toStr(json['endpoint']))).origin
        : '';
    return B31PushSubscription(
      platform: platform,
      id: id,
      userId: userId,
      endpoint: origin,
      endpointHash: hash as String?,
      hasDeviceToken: web ? null : true,
      userAgent: web ? toStr(json['userAgent']) : '',
      createdAt: toStr(json['createdAt']),
      updatedAt: toStr(json['updatedAt']),
    );
  }
}

class B31NotificationPreferences {
  const B31NotificationPreferences({
    required this.userId,
    required this.mentions,
    required this.replies,
    required this.likes,
    required this.follows,
    required this.directMessages,
    required this.groupEvents,
    required this.pushEnabled,
    required this.quietHoursEnabled,
    required this.quietStart,
    required this.quietEnd,
    required this.timezone,
    required this.updatedAt,
  });

  final int userId;
  final bool mentions;
  final bool replies;
  final bool likes;
  final bool follows;
  final bool directMessages;
  final bool groupEvents;
  final bool pushEnabled;
  final bool quietHoursEnabled;
  final String quietStart;
  final String quietEnd;
  final String timezone;
  final String updatedAt;

  factory B31NotificationPreferences.fromJson(Map<String, dynamic> json) {
    return B31NotificationPreferences(
      userId: toInt(json['userId']) ?? 0,
      mentions: toBool(json['mentions']),
      replies: toBool(json['replies']),
      likes: toBool(json['likes']),
      follows: toBool(json['follows']),
      directMessages: toBool(json['directMessages']),
      groupEvents: toBool(json['groupEvents']),
      pushEnabled: toBool(json['pushEnabled']),
      quietHoursEnabled: toBool(json['quietHoursEnabled']),
      quietStart: toStr(json['quietStart'], defaultValue: '22:00'),
      quietEnd: toStr(json['quietEnd'], defaultValue: '07:00'),
      timezone: toStr(json['timezone'], defaultValue: 'UTC'),
      updatedAt: toStr(json['updatedAt']),
    );
  }

  B31NotificationPreferences copyWith({
    bool? mentions,
    bool? replies,
    bool? likes,
    bool? follows,
    bool? directMessages,
    bool? groupEvents,
    bool? pushEnabled,
    bool? quietHoursEnabled,
    String? quietStart,
    String? quietEnd,
    String? timezone,
  }) {
    return B31NotificationPreferences(
      userId: userId,
      mentions: mentions ?? this.mentions,
      replies: replies ?? this.replies,
      likes: likes ?? this.likes,
      follows: follows ?? this.follows,
      directMessages: directMessages ?? this.directMessages,
      groupEvents: groupEvents ?? this.groupEvents,
      pushEnabled: pushEnabled ?? this.pushEnabled,
      quietHoursEnabled: quietHoursEnabled ?? this.quietHoursEnabled,
      quietStart: quietStart ?? this.quietStart,
      quietEnd: quietEnd ?? this.quietEnd,
      timezone: timezone ?? this.timezone,
      updatedAt: updatedAt,
    );
  }
}

enum B31PostSource { post, thread, unknown }

class B31ThreadPost {
  const B31ThreadPost({
    this.source = B31PostSource.unknown,
    required this.id,
    required this.authorId,
    required this.threadId,
    required this.threadPosition,
    required this.content,
    required this.visibility,
    required this.createdAt,
  });

  final int id;
  final int authorId;
  final int threadId;
  final int threadPosition;
  final B31PostSource source;
  final String content;
  final String visibility;
  final String createdAt;

  factory B31ThreadPost.fromJson(Map<String, dynamic> json, {
    B31PostSource source = B31PostSource.unknown,
  }) {
    return B31ThreadPost(
      source: source,
      id: toInt(json['id']) ?? 0,
      authorId: toInt(json['authorId']) ?? 0,
      threadId: toInt(json['threadId']) ?? 0,
      threadPosition: toInt(json['threadPosition']) ?? 0,
      content: toStr(json['content']),
      visibility: toStr(json['visibility'], defaultValue: 'public'),
      createdAt: toStr(json['createdAt']),
    );
  }
}

typedef B31ThreadAnchor = ({int id, int threadId, int authorId});

class B31PostThread {
  const B31PostThread({required this.threadId, required this.posts});

  final int threadId;
  final List<B31ThreadPost> posts;

  // The read endpoint takes a member ID, not a thread ID or a regular post ID.
  B31ThreadAnchor get createdAnchor {
    if (posts.isEmpty) throw const FormatException('Missing thread member');
    final first = posts.first;
    final anchor = (id: first.id, threadId: threadId, authorId: first.authorId);
    if (!matchesAnchor(anchor) || posts.last.threadPosition != posts.length) {
      throw const FormatException('Invalid created thread');
    }
    return anchor;
  }

  bool matchesAnchor(B31ThreadAnchor anchor) {
    if (anchor.id <= 0 ||
        anchor.authorId <= 0 ||
        threadId <= 0 ||
        threadId != anchor.threadId ||
        posts.length > b31MaxThreadPosts) {
      return false;
    }
    final ids = <int>{};
    var previous = 0;
    for (final post in posts) {
      if (post.id <= 0 ||
          !ids.add(post.id) ||
          post.threadId != threadId ||
          post.authorId != anchor.authorId ||
          post.threadPosition <= previous ||
          post.threadPosition > b31MaxThreadPosts) {
        return false;
      }
      previous = post.threadPosition;
    }
    return ids.contains(anchor.id);
  }

  factory B31PostThread.fromJson(Map<String, dynamic> json) {
    return B31PostThread(
      threadId: toInt(json['threadId']) ?? 0,
      posts: toList(json['posts'], (e) => B31ThreadPost.fromJson(toMap(e))),
    );
  }
}

class B31TimelinePage {
  const B31TimelinePage({required this.items, this.nextCursor});

  final List<B31ThreadPost> items;
  final String? nextCursor;

  static final _cursor = RegExp(r'^v1\.[1-9]\d*\.[0-9]{23}[01][0-9]{19}$');

  factory B31TimelinePage.decode(Object? data, int listId, String? cursor) {
    final legacy = data is List;
    final page = legacy ? null : toMap(data);
    final rows = legacy ? data : page?['items'];
    final next = page?['nextCursor'];
    if (rows is! List || rows.length > 50 ||
        (legacy && cursor != null) ||
        (!legacy && !(page?.containsKey('nextCursor') ?? false)) ||
        (next != null && (next is! String ||
            !_cursor.hasMatch(next) ||
            !next.startsWith('v1.$listId.') ||
            rows.length != 50 ||
            (cursor != null && next.compareTo(cursor) >= 0)))) {
      throw const FormatException('Invalid timeline page');
    }

    final seen = <(B31PostSource, int)>{};
    final items = <B31ThreadPost>[];
    for (final raw in rows) {
      final row = toMap(raw);
      final source = legacy ? B31PostSource.unknown : switch (row['source']) {
        'post' => B31PostSource.post,
        'thread' => B31PostSource.thread,
        _ => throw const FormatException('Invalid timeline source'),
      };
      final visibility = row['visibility'];
      if (row['content'] is! String || row['createdAt'] is! String ||
          (row['deleted'] != null && row['deleted'] != false) ||
          (!b31PostVisibilities.contains(visibility) &&
              !(source == B31PostSource.post && visibility == 'mentioned'))) {
        throw const FormatException('Invalid timeline entry');
      }
      for (final key in ['id', 'threadId', 'authorId', 'threadPosition']) {
        final value = row[key];
        if (value is! int || value < 1 || value > 9007199254740991) {
          throw const FormatException('Invalid timeline identifier');
        }
      }
      final post = B31ThreadPost.fromJson(row, source: source);
      if (post.threadPosition > b31MaxThreadPosts ||
          (!legacy && !seen.add((source, post.id)))) {
        throw const FormatException('Invalid timeline member');
      }
      items.add(post);
    }
    return B31TimelinePage(items: items, nextCursor: next as String?);
  }

  List<B31ThreadPost> appendTo(List<B31ThreadPost> previous) {
    final seen = {for (final post in previous) (post.source, post.id)};
    return [...previous, ...items.where((post) => seen.add((post.source, post.id)))];
  }
}

class B31UserList {
  const B31UserList({
    required this.id,
    required this.ownerId,
    required this.name,
    required this.description,
    required this.visibility,
    required this.memberCount,
    required this.createdAt,
    required this.updatedAt,
  });

  final int id;
  final int ownerId;
  final String name;
  final String description;
  final String visibility;
  final int memberCount;
  final String createdAt;
  final String updatedAt;

  factory B31UserList.fromJson(Map<String, dynamic> json) {
    return B31UserList(
      id: toInt(json['id']) ?? 0,
      ownerId: toInt(json['ownerId']) ?? 0,
      name: toStr(json['name']),
      description: toStr(json['description']),
      visibility: toStr(json['visibility'], defaultValue: 'private'),
      memberCount: toInt(json['memberCount']) ?? 0,
      createdAt: toStr(json['createdAt']),
      updatedAt: toStr(json['updatedAt']),
    );
  }
}

class B31ExportJob {
  const B31ExportJob({
    required this.id,
    required this.userId,
    required this.format,
    required this.status,
    required this.createdAt,
    required this.expiresAt,
    required this.artifactBytes,
    this.errorCode,
    this.failedAt,
  });

  final String id;
  final int userId;
  final String format;
  final String status;
  final String createdAt;
  final String expiresAt;
  final int? artifactBytes;
  final String? errorCode;
  final DateTime? failedAt;

  static final _utcTimestamp = RegExp(
    r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$',
  );

  static DateTime? _parseFailedAt(Object? value) {
    if (value is! String || !_utcTimestamp.hasMatch(value)) return null;
    final date = DateTime.tryParse(value);
    // DateTime.tryParse normalizes out-of-range components such as February 30.
    if (date == null ||
        !date.toIso8601String().startsWith(value.substring(0, 19))) {
      return null;
    }
    return date;
  }

  factory B31ExportJob.fromJson(Map<String, dynamic> json) {
    final failed = json['status'] == 'failed';
    return B31ExportJob(
      id: toStr(json['id']),
      userId: toInt(json['userId']) ?? 0,
      format: toStr(json['format']),
      status: toStr(json['status']),
      createdAt: toStr(json['createdAt']),
      expiresAt: toStr(json['expiresAt']),
      artifactBytes: toInt(json['artifactBytes']),
      errorCode: failed && json['errorCode'] == 'EXPORT_FAILED'
          ? 'EXPORT_FAILED'
          : null,
      failedAt: failed ? _parseFailedAt(json['failedAt']) : null,
    );
  }
}

class B31ExportDownload {
  const B31ExportDownload({required this.contentType, required this.bytes});

  final String contentType;
  final Uint8List bytes;
}

class B31ClientApi {
  B31ClientApi(this._client);

  final ApiClient _client;

  NativePushController? get nativePush => _client.nativePush;

  static bool isUnavailableError(Object error) {
    return error is ApiException &&
        (error.statusCode == 404 ||
            error.statusCode == 503 ||
            error.code == 40401 ||
            error.code == 50301);
  }

  static bool isConflictError(Object error) {
    return error is ApiException &&
        (error.statusCode == 409 || error.code == 40901);
  }

  static bool isExpiredError(Object error) {
    return error is ApiException &&
        (error.statusCode == 410 || error.code == 41001);
  }

  static bool isValidationError(Object error) {
    return error is ApiException &&
        (error.statusCode == 422 ||
            error.statusCode == 400 ||
            error.code == 42201 ||
            error.code == 40001);
  }

  static String validatePushEndpoint(String raw) {
    if (raw.isEmpty || utf8.encode(raw).length > b31MaxPushEndpointBytes) {
      throw ArgumentError('Invalid push endpoint length', 'endpoint');
    }
    for (final rune in raw.runes) {
      if (rune <= 0x20 || rune == 0x7f || rune == 0x5c) {
        throw ArgumentError('Illegal character in URL', 'endpoint');
      }
    }
    final authorityMatch = RegExp(
      r'^https://([^/?#]*)',
      caseSensitive: false,
    ).firstMatch(raw);
    final authority = authorityMatch?.group(1);
    if (authority == null ||
        authority.isEmpty ||
        authority.contains('@') ||
        authority.contains('%') ||
        authority.endsWith(':')) {
      throw ArgumentError('Unsupported HTTPS authority', 'endpoint');
    }
    final uri = Uri.tryParse(raw);
    if (uri == null ||
        uri.scheme.toLowerCase() != 'https' ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty) {
      throw ArgumentError('Must be clean HTTPS URL', 'endpoint');
    }
    if (uri.hasPort && uri.port != 443) {
      throw ArgumentError('Only port 443 allowed', 'endpoint');
    }
    var host = uri.host.toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) {
      throw ArgumentError('IPv6 literal forbidden', 'endpoint');
    }
    if (host.contains(':')) {
      throw ArgumentError('Colon forbidden in host', 'endpoint');
    }
    if (host.endsWith('.')) host = host.substring(0, host.length - 1);
    if (host.isEmpty || host.length > 253 || !host.contains('.')) {
      throw ArgumentError('Public FQDN required', 'endpoint');
    }
    for (final suffix in _blockedPushSuffixes) {
      if (host == suffix || host.endsWith('.$suffix')) {
        throw ArgumentError('Blocked internal suffix', 'endpoint');
      }
    }
    final labels = host.split('.');
    if (!labels.every((label) => _dnsLabelRegex.hasMatch(label))) {
      throw ArgumentError('Invalid DNS label', 'endpoint');
    }
    if (labels.every((label) => _numericLabelRegex.hasMatch(label)) ||
        RegExp(r'^\d+$').hasMatch(labels.last)) {
      throw ArgumentError('IP literal forbidden', 'endpoint');
    }
    final normalized = uri
        .replace(host: host, path: uri.path.isEmpty ? '/' : uri.path)
        .removeFragment()
        .toString();
    if (utf8.encode(normalized).length > b31MaxPushEndpointBytes) {
      throw ArgumentError('Invalid push endpoint length', 'endpoint');
    }
    return normalized;
  }

  static ({String p256dh, String auth}) validatePushKeys({
    required String p256dh,
    required String auth,
  }) {
    if (p256dh.length != 87 || !_b64UrlRegex.hasMatch(p256dh)) {
      throw ArgumentError('Must be 87 Base64URL chars', 'p256dh');
    }
    final pubBytes = _decodeBase64UrlUnpadded(p256dh);
    if (pubBytes.length != 65 || pubBytes[0] != 0x04) {
      throw ArgumentError('Must be 65B 0x04 key', 'p256dh');
    }
    if (auth.length != 22 || !_b64UrlRegex.hasMatch(auth)) {
      throw ArgumentError('Must be 22 Base64URL chars', 'auth');
    }
    final authBytes = _decodeBase64UrlUnpadded(auth);
    if (authBytes.length != 16) {
      throw ArgumentError('Must decode to 16 bytes', 'auth');
    }
    return (p256dh: p256dh, auth: auth);
  }

  static Uint8List _decodeBase64UrlUnpadded(String raw) {
    final padLen = (4 - (raw.length % 4)) % 4;
    final padded = raw + ('=' * padLen);
    try {
      return base64Url.decode(padded);
    } on FormatException {
      throw ArgumentError('Invalid push key encoding');
    }
  }

  static int parseHhMmMinutes(String raw) {
    final match = _hhmmRegex.firstMatch(raw);
    if (match == null) {
      throw ArgumentError.value(raw, 'time', 'Must be 00:00..23:59 HH:MM');
    }
    return int.parse(match.group(1)!) * 60 + int.parse(match.group(2)!);
  }

  static bool isInQuietHoursLocal({
    required int localMinutes,
    required B31NotificationPreferences prefs,
  }) {
    if (!prefs.quietHoursEnabled) return false;
    final start = parseHhMmMinutes(prefs.quietStart);
    final end = parseHhMmMinutes(prefs.quietEnd);
    if (start == end) return true;
    if (start < end) return localMinutes >= start && localMinutes < end;
    return localMinutes >= start || localMinutes < end;
  }

  static List<Map<String, String>> validateThreadItems(List<String> items) {
    if (items.isEmpty || items.length > b31MaxThreadPosts) {
      throw ArgumentError.value(items, 'items', 'Must have 1..25 items');
    }
    return [
      for (final raw in items)
        if (raw.trim().isEmpty || raw.runes.length > b31MaxPostContentChars)
          throw ArgumentError('Thread item blank or exceeds 2000 chars')
        else
          {'content': raw},
    ];
  }

  static String validateListName(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty || trimmed.runes.length > b31MaxListNameChars) {
      throw ArgumentError.value(raw, 'name', 'List name must be 1..64 chars');
    }
    return trimmed;
  }

  static String validateListDescription(String raw) {
    final trimmed = raw.trim();
    if (trimmed.runes.length > b31MaxListDescChars) {
      throw ArgumentError.value(
        raw,
        'description',
        'List description exceeds 256 chars',
      );
    }
    return trimmed;
  }

  static String validateExportFormat(String raw) {
    if (!b31ExportFormats.contains(raw)) {
      throw ArgumentError.value(raw, 'format', 'Must be json|markdown|zip');
    }
    return raw;
  }

  Future<List<B31PushSubscription>> listPushSubscriptions({
    CancelToken? cancelToken,
  }) {
    return _client.requestData<List<B31PushSubscription>>(
      '/api/v2/push/subscriptions',
      cancelToken: cancelToken,
      decode: (data) =>
          toList(data, (item) => B31PushSubscription.fromJson(toMap(item))),
    );
  }

  Future<B31PushSubscription> upsertPushSubscription({
    required String endpoint,
    required String p256dh,
    required String auth,
    String? userAgent,
    CancelToken? cancelToken,
  }) {
    final validEndpoint = validatePushEndpoint(endpoint);
    final validKeys = validatePushKeys(p256dh: p256dh, auth: auth);
    return _client.requestData<B31PushSubscription>(
      '/api/v2/push/subscriptions',
      method: 'POST',
      cancelToken: cancelToken,
      data: <String, dynamic>{
        'endpoint': validEndpoint,
        'keys': {'p256dh': validKeys.p256dh, 'auth': validKeys.auth},
        if (userAgent != null && userAgent.trim().isNotEmpty)
          'userAgent': userAgent.trim(),
      },
      decode: (data) {
        final receipt = B31PushSubscription.fromJson(toMap(data));
        final expectedHash = sha256.convert(utf8.encode(validEndpoint)).toString();
        if (receipt.platform != PushPlatform.webPush ||
            receipt.endpointHash != expectedHash) {
          throw const FormatException('Unexpected web push registration');
        }
        return receipt;
      },
    );
  }

  Future<B31PushSubscription> registerNativePush({
    required PushPlatform platform,
    required String deviceToken,
    required String accessToken,
    required int userId,
  }) async {
    final valid = switch (platform) {
      PushPlatform.webPush => false,
      PushPlatform.apns => RegExp(r'^[a-fA-F0-9]{64}$').hasMatch(deviceToken),
      PushPlatform.fcm => RegExp(r'^[A-Za-z0-9_:-]{1,4000}$').hasMatch(deviceToken),
    };
    if (!valid) {
      throw const FormatException('Invalid device token');
    }
    final data = await _client.requestPushBinding(
      accessToken: accessToken,
      registration: {
        'platform': platform.wire,
        'deviceToken': platform == PushPlatform.apns
            ? deviceToken.toLowerCase()
            : deviceToken,
      },
    );
    final receipt = B31PushSubscription.fromJson(toMap(data));
    if (receipt.platform != platform || receipt.userId != userId) {
      throw const FormatException('Unexpected push registration');
    }
    return receipt;
  }

  Future<void> revokeNativePush(String id, String accessToken) async {
    final receipt = await _client.requestPushBinding(
      accessToken: accessToken,
      registration: null,
      removeId: id,
    );
    if (!confirmsPushDeletion(receipt, id)) {
      throw const FormatException('Invalid deletion receipt');
    }
  }

  static bool confirmsPushDeletion(Object? data, String id) {
    return id.isNotEmpty &&
        data is Map<String, dynamic> &&
        data['deleted'] == true &&
        data['id'] == id;
  }

  Future<void> deletePushSubscription(
    String id, {
    CancelToken? cancelToken,
  }) async {
    if (!B31PushSubscription._idPattern.hasMatch(id)) {
      throw ArgumentError('Invalid push subscription id', 'id');
    }
    final confirmed = await _client.requestData<bool>(
      '/api/v2/push/subscriptions/$id',
      method: 'DELETE',
      cancelToken: cancelToken,
      decode: (data) => confirmsPushDeletion(data, id),
    );
    if (!confirmed) throw const FormatException('Invalid deletion receipt');
  }

  Future<B31NotificationPreferences> getNotificationPreferences({
    CancelToken? cancelToken,
  }) {
    return _client.requestData<B31NotificationPreferences>(
      '/api/v2/notifications/preferences',
      cancelToken: cancelToken,
      decode: (data) => B31NotificationPreferences.fromJson(toMap(data)),
    );
  }

  Future<B31NotificationPreferences> updateNotificationPreferences(
    Map<String, dynamic> patch, {
    CancelToken? cancelToken,
  }) {
    if (patch['quietStart'] is String) {
      parseHhMmMinutes(patch['quietStart'] as String);
    }
    if (patch['quietEnd'] is String) {
      parseHhMmMinutes(patch['quietEnd'] as String);
    }
    return _client.requestData<B31NotificationPreferences>(
      '/api/v2/notifications/preferences',
      method: 'PATCH',
      data: patch,
      cancelToken: cancelToken,
      decode: (data) => B31NotificationPreferences.fromJson(toMap(data)),
    );
  }

  Future<B31PostThread> createPostThread({
    required List<String> items,
    String visibility = 'public',
    CancelToken? cancelToken,
  }) {
    final validItems = validateThreadItems(items);
    if (!b31PostVisibilities.contains(visibility)) {
      throw ArgumentError.value(visibility, 'visibility', 'Invalid visibility');
    }
    return _client.requestData<B31PostThread>(
      '/api/v2/posts/threads',
      method: 'POST',
      data: {'items': validItems, 'visibility': visibility},
      cancelToken: cancelToken,
      decode: (data) => B31PostThread.fromJson(toMap(data)),
    );
  }

  Future<B31PostThread> getPostThread(
    int postId, {
    CancelToken? cancelToken,
  }) {
    if (postId <= 0) throw ArgumentError.value(postId, 'postId');
    return _client.requestData<B31PostThread>(
      '/api/v2/posts/$postId/thread',
      cancelToken: cancelToken,
      decode: (data) => B31PostThread.fromJson(toMap(data)),
    );
  }

  Future<List<B31UserList>> listUserLists({CancelToken? cancelToken}) {
    return _client.requestData<List<B31UserList>>(
      '/api/v2/lists',
      cancelToken: cancelToken,
      decode: (data) =>
          toList(data, (item) => B31UserList.fromJson(toMap(item))),
    );
  }

  Future<B31UserList> createUserList({
    required String name,
    String description = '',
    String visibility = 'private',
    CancelToken? cancelToken,
  }) {
    final validName = validateListName(name);
    final validDesc = validateListDescription(description);
    if (!b31ListVisibilities.contains(visibility)) {
      throw ArgumentError.value(visibility, 'visibility', 'Invalid visibility');
    }
    return _client.requestData<B31UserList>(
      '/api/v2/lists',
      method: 'POST',
      data: {
        'name': validName,
        'description': validDesc,
        'visibility': visibility,
      },
      cancelToken: cancelToken,
      decode: (data) => B31UserList.fromJson(toMap(data)),
    );
  }

  Future<B31UserList> getUserList(int listId, {CancelToken? cancelToken}) {
    return _client.requestData<B31UserList>(
      '/api/v2/lists/$listId',
      cancelToken: cancelToken,
      decode: (data) => B31UserList.fromJson(toMap(data)),
    );
  }

  Future<B31UserList> updateUserList({
    required int listId,
    String? name,
    String? description,
    String? visibility,
    CancelToken? cancelToken,
  }) {
    final data = <String, dynamic>{
      if (name != null) 'name': validateListName(name),
      if (description != null) 'description': validateListDescription(description),
      if (visibility != null) 'visibility': visibility,
    };
    return _client.requestData<B31UserList>(
      '/api/v2/lists/$listId',
      method: 'PATCH',
      data: data,
      cancelToken: cancelToken,
      decode: (data) => B31UserList.fromJson(toMap(data)),
    );
  }

  Future<void> deleteUserList(int listId, {CancelToken? cancelToken}) async {
    await _client.request<dynamic>(
      '/api/v2/lists/$listId',
      method: 'DELETE',
      cancelToken: cancelToken,
    );
  }

  Future<B31UserList> addUserListMember({
    required int listId,
    required int userId,
    CancelToken? cancelToken,
  }) {
    return _client.requestData<B31UserList>(
      '/api/v2/lists/$listId/members/$userId',
      method: 'POST',
      cancelToken: cancelToken,
      decode: (data) => B31UserList.fromJson(toMap(data)),
    );
  }

  Future<B31UserList> removeUserListMember({
    required int listId,
    required int userId,
    CancelToken? cancelToken,
  }) {
    return _client.requestData<B31UserList>(
      '/api/v2/lists/$listId/members/$userId',
      method: 'DELETE',
      cancelToken: cancelToken,
      decode: (data) => B31UserList.fromJson(toMap(data)),
    );
  }

  Future<B31TimelinePage> getUserListTimeline(
    int listId, {
    String? cursor,
    CancelToken? cancelToken,
  }) {
    return _client.requestData<B31TimelinePage>(
      '/api/v2/lists/$listId/timeline',
      query: {'pageMode': 'cursor', if (cursor != null) 'cursor': cursor},
      cancelToken: cancelToken,
      decode: (data) => B31TimelinePage.decode(data, listId, cursor),
    );
  }

  Future<B31ExportJob> createAccountExport({
    required String format,
    CancelToken? cancelToken,
  }) {
    final validFormat = validateExportFormat(format);
    return _client.requestData<B31ExportJob>(
      '/api/v2/account/exports',
      method: 'POST',
      data: {'format': validFormat},
      cancelToken: cancelToken,
      decode: (data) => B31ExportJob.fromJson(toMap(data)),
    );
  }

  Future<B31ExportJob> getAccountExportStatus(
    String id, {
    CancelToken? cancelToken,
  }) {
    final trimmed = id.trim();
    if (trimmed.isEmpty) throw ArgumentError.value(id, 'id', 'Missing id');
    return _client.requestData<B31ExportJob>(
      '/api/v2/account/exports/${Uri.encodeComponent(trimmed)}',
      cancelToken: cancelToken,
      decode: (data) => B31ExportJob.fromJson(toMap(data)),
    );
  }

  Future<B31ExportDownload> downloadAccountExport(
    String id, {
    CancelToken? cancelToken,
  }) async {
    final trimmed = id.trim();
    if (trimmed.isEmpty) throw ArgumentError.value(id, 'id', 'Missing id');
    final response = await _client.raw.get<List<int>>(
      '/api/v2/account/exports/${Uri.encodeComponent(trimmed)}/download',
      cancelToken: cancelToken,
      options: Options(responseType: ResponseType.bytes),
    );
    final status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      throw ApiException(
        code: status * 100 + 1,
        statusCode: status,
        message: 'Export download failed ($status)',
        requestId: ApiException.responseId(response.headers.map),
      );
    }
    return B31ExportDownload(
      contentType:
          response.headers.value('content-type') ?? 'application/octet-stream',
      bytes: Uint8List.fromList(response.data ?? const []),
    );
  }
}
