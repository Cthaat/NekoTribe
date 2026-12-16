// B31 客户端扩展功能的数据模型、本地校验规则与 REST API 客户端。
// 覆盖四大业务域：Web Push 订阅与防 SSRF 校验、通知偏好与免打扰时间窗计算、
// 多段串推（Thread）创建与读取、自定义用户列表及时间线，以及账号数据导出归档与二进制下载。

import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';

import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';

/// 编译期开关：默认是否启用 B31 客户端特性入口。
const bool kB31ClientEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B31_CLIENT_ENABLED',
  defaultValue: true,
);

/// 单用户允许注册的 Web Push 订阅数量上限。
const int b31MaxPushSubscriptions = 10;

/// 推送端点 URL 的 UTF-8 最大字节数限制。
const int b31MaxPushEndpointBytes = 2048;

/// 单条串推（Thread）最多包含的帖子段数。
const int b31MaxThreadPosts = 25;

/// 串推单段正文允许的最大 Unicode 字符数。
const int b31MaxPostContentChars = 2000;

/// 单用户可创建的自定义列表数量上限。
const int b31MaxListsPerUser = 20;

/// 单个自定义列表允许包含的成员数量上限。
const int b31MaxListMembers = 200;

/// 自定义列表名称的最大字符数。
const int b31MaxListNameChars = 64;

/// 自定义列表描述的最大字符数。
const int b31MaxListDescChars = 256;

/// 支持的账号导出归档格式白名单。
const List<String> b31ExportFormats = ['json', 'markdown', 'zip'];

/// 支持的串推帖子可见性白名单。
const List<String> b31PostVisibilities = ['public', 'followers', 'private'];

/// 支持的自定义列表可见性白名单。
const List<String> b31ListVisibilities = ['public', 'private'];

// 禁止作为 Web Push 推送端点的内网/保留域名后缀，用于客户端侧防 SSRF。
const List<String> _blockedPushSuffixes = [
  'localhost',
  'local',
  'internal',
  'home.arpa',
  'onion',
];
// 未填充 Base64URL 字符集正则（用于校验 p256dh/auth 密钥）。
final RegExp _b64UrlRegex = RegExp(r'^[A-Za-z0-9_-]+$');
// RFC 1035/1123 标准 DNS 标签校验正则。
final RegExp _dnsLabelRegex = RegExp(
  r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$',
  caseSensitive: false,
);
// 用于识别十进制/八进制/十六进制纯数字主机标签（拒绝 IP 字面量绕过）。
final RegExp _numericLabelRegex = RegExp(
  r'^(?:0x[0-9a-f]+|0[0-7]+|\d+)$',
  caseSensitive: false,
);
// 24 小时制 HH:MM 格式校验正则。
final RegExp _hhmmRegex = RegExp(r'^([01]\d|2[0-3]):([0-5]\d)$');

/// 已登记的 Web Push 推送订阅记录。
class B31PushSubscription {
  const B31PushSubscription({
    required this.id,
    required this.userId,
    required this.endpoint,
    required this.userAgent,
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final int userId;
  final String endpoint;
  final String userAgent;
  final String createdAt;
  final String updatedAt;

  factory B31PushSubscription.fromJson(Map<String, dynamic> json) {
    return B31PushSubscription(
      id: toStr(json['id']),
      userId: toInt(json['userId']) ?? 0,
      endpoint: toStr(json['endpoint']),
      userAgent: toStr(json['userAgent']),
      createdAt: toStr(json['createdAt']),
      updatedAt: toStr(json['updatedAt']),
    );
  }
}

/// 用户的通知通道开关、免打扰时段与时区偏好配置。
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

/// 串推（Thread）中的单条帖子项，包含所属串 ID 与段序号。
class B31ThreadPost {
  const B31ThreadPost({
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
  final String content;
  final String visibility;
  final String createdAt;

  factory B31ThreadPost.fromJson(Map<String, dynamic> json) {
    return B31ThreadPost(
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

/// 完整串推聚合对象，按顺序包含该串推下的全部 `B31ThreadPost`。
class B31PostThread {
  const B31PostThread({required this.threadId, required this.posts});

  final int threadId;
  final List<B31ThreadPost> posts;

  factory B31PostThread.fromJson(Map<String, dynamic> json) {
    return B31PostThread(
      threadId: toInt(json['threadId']) ?? 0,
      posts: toList(json['posts'], (e) => B31ThreadPost.fromJson(toMap(e))),
    );
  }
}

/// 用户创建的自定义关注列表元数据。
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

/// 账号数据导出任务的状态与过期元数据。
class B31ExportJob {
  const B31ExportJob({
    required this.id,
    required this.userId,
    required this.format,
    required this.status,
    required this.createdAt,
    required this.expiresAt,
    required this.artifactBytes,
  });

  final String id;
  final int userId;
  final String format;
  final String status;
  final String createdAt;
  final String expiresAt;
  final int? artifactBytes;

  factory B31ExportJob.fromJson(Map<String, dynamic> json) {
    return B31ExportJob(
      id: toStr(json['id']),
      userId: toInt(json['userId']) ?? 0,
      format: toStr(json['format']),
      status: toStr(json['status']),
      createdAt: toStr(json['createdAt']),
      expiresAt: toStr(json['expiresAt']),
      artifactBytes: toInt(json['artifactBytes']),
    );
  }
}

/// 账号导出归档下载结果，携带 MIME 类型与原始字节内容。
class B31ExportDownload {
  const B31ExportDownload({required this.contentType, required this.bytes});

  final String contentType;
  final Uint8List bytes;
}

/// B31 模块的统一 API 客户端与前置输入校验器集合。
class B31ClientApi {
  B31ClientApi(this._client);

  final ApiClient _client;

  /// 判断异常是否属于功能未开启或服务端不可用（404/503 及对应业务错误码）。
  static bool isUnavailableError(Object error) {
    return error is ApiException &&
        (error.statusCode == 404 ||
            error.statusCode == 503 ||
            error.code == 40401 ||
            error.code == 50301);
  }

  /// 判断异常是否属于资源状态冲突（409，如导出任务已存在或尚未就绪）。
  static bool isConflictError(Object error) {
    return error is ApiException &&
        (error.statusCode == 409 || error.code == 40901);
  }

  /// 判断异常是否属于资源已过期（410，如归档文件超出保留期）。
  static bool isExpiredError(Object error) {
    return error is ApiException &&
        (error.statusCode == 410 || error.code == 41001);
  }

  /// 判断异常是否属于请求参数校验失败（400/422 及对应业务错误码）。
  static bool isValidationError(Object error) {
    return error is ApiException &&
        (error.statusCode == 422 ||
            error.statusCode == 400 ||
            error.code == 42201 ||
            error.code == 40001);
  }

  /// 严格校验并规范化 Web Push 订阅端点 URL，拒绝非 HTTPS、非 443 端口、IP 字面量及内网保留后缀。
  static String validatePushEndpoint(String raw) {
    if (raw.isEmpty || utf8.encode(raw).length > b31MaxPushEndpointBytes) {
      throw ArgumentError.value(raw, 'endpoint', 'Invalid push endpoint length');
    }
    // 禁止控制字符、空格与反斜杠，避免不同 URL 解析器对 authority 解释不一致。
    for (final rune in raw.runes) {
      if (rune <= 0x20 || rune == 0x7f || rune == 0x5c) {
        throw ArgumentError.value(raw, 'endpoint', 'Illegal character in URL');
      }
    }
    // 在进入 Uri.tryParse 前预先拦截 userinfo（@）、百分号编码主机与空端口（尾随冒号）。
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
      throw ArgumentError.value(raw, 'endpoint', 'Unsupported HTTPS authority');
    }
    final uri = Uri.tryParse(raw);
    if (uri == null ||
        uri.scheme.toLowerCase() != 'https' ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty) {
      throw ArgumentError.value(raw, 'endpoint', 'Must be clean HTTPS URL');
    }
    if (uri.hasPort && uri.port != 443) {
      throw ArgumentError.value(raw, 'endpoint', 'Only port 443 allowed');
    }
    var host = uri.host.toLowerCase();
    // 禁止 IPv6 字面量与带冒号主机，再规范化根域尾随点号并校验公网 FQDN 结构。
    if (host.startsWith('[') && host.endsWith(']')) {
      throw ArgumentError.value(raw, 'endpoint', 'IPv6 literal forbidden');
    }
    if (host.contains(':')) {
      throw ArgumentError.value(raw, 'endpoint', 'Colon forbidden in host');
    }
    if (host.endsWith('.')) host = host.substring(0, host.length - 1);
    if (host.isEmpty || host.length > 253 || !host.contains('.')) {
      throw ArgumentError.value(raw, 'endpoint', 'Public FQDN required');
    }
    for (final suffix in _blockedPushSuffixes) {
      if (host == suffix || host.endsWith('.$suffix')) {
        throw ArgumentError.value(raw, 'endpoint', 'Blocked internal suffix');
      }
    }
    final labels = host.split('.');
    if (!labels.every((label) => _dnsLabelRegex.hasMatch(label))) {
      throw ArgumentError.value(raw, 'endpoint', 'Invalid DNS label');
    }
    // 拒绝全部为数值形式（含 0x/八进制变体）或顶级标签为纯数字的主机，拦截 IPv4 绕过。
    if (labels.every((label) => _numericLabelRegex.hasMatch(label)) ||
        RegExp(r'^\d+$').hasMatch(labels.last)) {
      throw ArgumentError.value(raw, 'endpoint', 'IP literal forbidden');
    }
    // 剥离 URL fragment，保证相同端点的服务端幂等去重。
    return uri.removeFragment().toString();
  }

  /// 校验 Web Push `p256dh` 公钥与 `auth` 鉴权密钥的未填充 Base64URL 编码及解码字节规范。
  static ({String p256dh, String auth}) validatePushKeys({
    required String p256dh,
    required String auth,
  }) {
    // 65 字节未压缩 P-256 公钥在无填充 Base64URL 下固定为 87 字符，且首字节必须为 0x04。
    if (p256dh.length != 87 || !_b64UrlRegex.hasMatch(p256dh)) {
      throw ArgumentError.value(p256dh, 'p256dh', 'Must be 87 Base64URL chars');
    }
    final pubBytes = _decodeBase64UrlUnpadded(p256dh);
    if (pubBytes.length != 65 || pubBytes[0] != 0x04) {
      throw ArgumentError.value(p256dh, 'p256dh', 'Must be 65B 0x04 key');
    }
    // 16 字节随机 auth 密钥在无填充 Base64URL 下固定为 22 字符。
    if (auth.length != 22 || !_b64UrlRegex.hasMatch(auth)) {
      throw ArgumentError.value(auth, 'auth', 'Must be 22 Base64URL chars');
    }
    final authBytes = _decodeBase64UrlUnpadded(auth);
    if (authBytes.length != 16) {
      throw ArgumentError.value(auth, 'auth', 'Must decode to 16 bytes');
    }
    return (p256dh: p256dh, auth: auth);
  }

  /// 为无 `=` 填充的 Base64URL 字符串补齐长度后解码为原始字节数组。
  static Uint8List _decodeBase64UrlUnpadded(String raw) {
    final padLen = (4 - (raw.length % 4)) % 4;
    final padded = raw + ('=' * padLen);
    return base64Url.decode(padded);
  }

  /// 将 `HH:MM` 格式的时间文本解析为当日零点起的分钟偏移量（0..1439）。
  static int parseHhMmMinutes(String raw) {
    final match = _hhmmRegex.firstMatch(raw);
    if (match == null) {
      throw ArgumentError.value(raw, 'time', 'Must be 00:00..23:59 HH:MM');
    }
    return int.parse(match.group(1)!) * 60 + int.parse(match.group(2)!);
  }

  /// 判断给定的本地分钟偏移是否落入用户配置的免打扰时间段，支持跨午夜区间与全天静默。
  static bool isInQuietHoursLocal({
    required int localMinutes,
    required B31NotificationPreferences prefs,
  }) {
    if (!prefs.quietHoursEnabled) return false;
    final start = parseHhMmMinutes(prefs.quietStart);
    final end = parseHhMmMinutes(prefs.quietEnd);
    // 起止相同视为全天免打扰；start < end 为同日左闭右开区间；否则按跨午夜两段判断。
    if (start == end) return true;
    if (start < end) return localMinutes >= start && localMinutes < end;
    return localMinutes >= start || localMinutes < end;
  }

  /// 校验串推各段内容非空且不超过单段字符数与总段数上限，转换为接口提交结构。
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

  /// 校验并裁剪自定义列表名称（1..64 个 Unicode 字符）。
  static String validateListName(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty || trimmed.runes.length > b31MaxListNameChars) {
      throw ArgumentError.value(raw, 'name', 'List name must be 1..64 chars');
    }
    return trimmed;
  }

  /// 校验并裁剪自定义列表简介（最多 256 个 Unicode 字符，允许为空）。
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

  /// 校验导出格式是否位于 `b31ExportFormats` 白名单内。
  static String validateExportFormat(String raw) {
    if (!b31ExportFormats.contains(raw)) {
      throw ArgumentError.value(raw, 'format', 'Must be json|markdown|zip');
    }
    return raw;
  }

  /// 拉取当前用户的全部 Web Push 订阅记录。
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

  /// 注册或更新一条 Web Push 订阅，发送前先执行本地端点与加密密钥强校验。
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
      decode: (data) => B31PushSubscription.fromJson(toMap(data)),
    );
  }

  /// 删除指定 ID 的 Web Push 订阅记录。
  Future<void> deletePushSubscription(
    String id, {
    CancelToken? cancelToken,
  }) async {
    final trimmed = id.trim();
    if (trimmed.isEmpty) throw ArgumentError.value(id, 'id', 'Missing id');
    await _client.request<dynamic>(
      '/api/v2/push/subscriptions/${Uri.encodeComponent(trimmed)}',
      method: 'DELETE',
      cancelToken: cancelToken,
    );
  }

  /// 获取当前用户的通知偏好与免打扰设置。
  Future<B31NotificationPreferences> getNotificationPreferences({
    CancelToken? cancelToken,
  }) {
    return _client.requestData<B31NotificationPreferences>(
      '/api/v2/notifications/preferences',
      cancelToken: cancelToken,
      decode: (data) => B31NotificationPreferences.fromJson(toMap(data)),
    );
  }

  /// 局部更新通知偏好配置；若补丁包含免打扰起止时间则先校验 `HH:MM` 格式。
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

  /// 原子发布一条包含多段帖子的串推（Thread）。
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

  /// 根据串推内任意帖子 ID 查询完整的串推帖子列表。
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

  /// 获取当前用户拥有的自定义列表清单。
  Future<List<B31UserList>> listUserLists({CancelToken? cancelToken}) {
    return _client.requestData<List<B31UserList>>(
      '/api/v2/lists',
      cancelToken: cancelToken,
      decode: (data) =>
          toList(data, (item) => B31UserList.fromJson(toMap(item))),
    );
  }

  /// 创建一个新的自定义用户列表。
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

  /// 查询单个自定义列表的详情元数据。
  Future<B31UserList> getUserList(int listId, {CancelToken? cancelToken}) {
    return _client.requestData<B31UserList>(
      '/api/v2/lists/$listId',
      cancelToken: cancelToken,
      decode: (data) => B31UserList.fromJson(toMap(data)),
    );
  }

  /// 局部修改自定义列表的名称、简介或可见性。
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

  /// 删除指定自定义列表。
  Future<void> deleteUserList(int listId, {CancelToken? cancelToken}) async {
    await _client.request<dynamic>(
      '/api/v2/lists/$listId',
      method: 'DELETE',
      cancelToken: cancelToken,
    );
  }

  /// 向指定自定义列表添加成员并返回更新后的列表信息。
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

  /// 从指定自定义列表移除成员并返回更新后的列表信息。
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

  /// 获取自定义列表成员发布的帖子时间线。
  Future<List<B31ThreadPost>> getUserListTimeline(
    int listId, {
    CancelToken? cancelToken,
  }) {
    return _client.requestData<List<B31ThreadPost>>(
      '/api/v2/lists/$listId/timeline',
      cancelToken: cancelToken,
      decode: (data) =>
          toList(data, (item) => B31ThreadPost.fromJson(toMap(item))),
    );
  }

  /// 发起指定格式的账号数据导出异步任务。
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

  /// 轮询指定导出任务的最新状态与过期时间。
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

  /// 以原始字节流形式下载已就绪的账号导出归档包，并将非 2xx 响应转换为 `ApiException`。
  Future<B31ExportDownload> downloadAccountExport(
    String id, {
    CancelToken? cancelToken,
  }) async {
    final trimmed = id.trim();
    if (trimmed.isEmpty) throw ArgumentError.value(id, 'id', 'Missing id');
    // 绕过 JSON 统一解包逻辑直接通过底层 Dio 拉取二进制文件体。
    final response = await _client.raw.get<List<int>>(
      '/api/v2/account/exports/${Uri.encodeComponent(trimmed)}/download',
      cancelToken: cancelToken,
      options: Options(responseType: ResponseType.bytes),
    );
    final status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      // 按统一约定推导业务错误码（如 409 -> 40901，410 -> 41001）便于上层识别冲突与过期。
      throw ApiException(
        code: status * 100 + 1,
        statusCode: status,
        message: 'Export download failed ($status)',
      );
    }
    return B31ExportDownload(
      contentType:
          response.headers.value('content-type') ?? 'application/octet-stream',
      bytes: Uint8List.fromList(response.data ?? const []),
    );
  }
}
