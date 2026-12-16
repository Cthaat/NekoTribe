// B2.3 AI 阅读辅助（翻译、帖子摘要、频道摘要）与群组知识文档管理 API 客户端。
// 负责请求体 UTF-8 字节上限与 BCP-47 语言标签前置校验、响应信封与状态不变量解码，
// 以及群组知识文档基于 `revision` 的乐观并发更新/删除和 409/404/503 错误分类。

import 'dart:convert';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';

/// 编译期控制 B2.3 阅读辅助功能默认开关的环境变量标志。
const bool kB23AiReadingEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B23_CLIENT_ENABLED',
  defaultValue: true,
);

/// B2.3 接口约束的通用安全 ID 上界、请求字段 UTF-8 字节上限及分页限制常量。
const int b23MaxId = 999999999999999;
const int b23TranslateMaxBytes = 8192;
const int b23DocTitleMaxBytes = 256;
const int b23DocContentMaxBytes = 65536;
const int b23DefaultLimit = 20;
const int b23MaxLimit = 50;

/// 翻译接口支持的规范 BCP-47 目标/源语言标签列表。
const List<String> b23LanguageTags = [
  'ar',
  'de',
  'en',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'pt',
  'ru',
  'zh-Hans',
  'zh-Hant',
];

// 小写标签到标准大小写标签的快速查表映射，用于大小写不敏感归一化。
final Map<String, String> _canonicalLanguageMap = {
  for (final tag in b23LanguageTags) tag.toLowerCase(): tag,
};

/// 摘要与频道速览结果的生成状态枚举（无可总结内容或已生成）。
enum B23ReadingStatus {
  empty,
  generated;

  /// 解析后端状态字符串，非法值抛出 `FormatException`。
  static B23ReadingStatus parse(Object? raw) {
    return switch (raw) {
      'empty' => B23ReadingStatus.empty,
      'generated' => B23ReadingStatus.generated,
      _ => throw const FormatException('Invalid B2.3 reading status'),
    };
  }
}

/// 文本翻译接口的解码结果。
class B23TranslateResult {
  const B23TranslateResult({
    required this.text,
    required this.targetLanguage,
  });

  final String text;
  final String targetLanguage;

  /// 从完整响应信封中提取并校验非空译文与规范化后的目标语言标签。
  factory B23TranslateResult.fromEnvelope(Object? envelope) {
    final env = toMap(envelope);
    final data = toMap(env['data']);
    final text = data['text'];
    if (text is! String || text.isEmpty) {
      throw const FormatException('Expected non-empty translate text');
    }
    final target = B23AiReadingApi.normalizeLanguageTag(data['target_language']);
    return B23TranslateResult(text: text, targetLanguage: target);
  }
}

/// 帖子摘要引用的来源条目（主帖或评论）。
class B23PostSourceRef {
  const B23PostSourceRef({required this.kind, required this.id});

  final String kind; // 'post' | 'comment'
  final int id;

  /// 解析并校验来源类别（仅限 `post` / `comment`）与安全正整数 ID。
  factory B23PostSourceRef.fromJson(Map<String, dynamic> json) {
    final kind = json['kind'];
    if (kind != 'post' && kind != 'comment') {
      throw FormatException('Invalid post summary source kind: $kind');
    }
    return B23PostSourceRef(kind: kind as String, id: _requireSafeId(json['id']));
  }
}

/// 帖子 AI 摘要响应模型。
class B23PostSummaryResult {
  const B23PostSummaryResult({
    required this.status,
    required this.text,
    required this.sources,
  });

  final B23ReadingStatus status;
  final String? text;
  final List<B23PostSourceRef> sources;

  /// 从完整响应信封解码帖子摘要，并验证 `empty` 与 `generated` 状态下的字段不变量。
  factory B23PostSummaryResult.fromEnvelope(Object? envelope) {
    final env = toMap(envelope);
    final data = toMap(env['data']);
    final status = B23ReadingStatus.parse(data['status']);
    final rawSources = data['sources'];
    if (rawSources is! List) {
      throw const FormatException('Expected list in summary sources');
    }
    final sources = rawSources
        .map((e) => B23PostSourceRef.fromJson(toMap(e)))
        .toList(growable: false);
    final rawText = data['text'];
    // `empty` 状态要求正文为空且无引用来源；`generated` 状态则必须包含非空白摘要文本。
    if (status == B23ReadingStatus.empty) {
      if (rawText != null || sources.isNotEmpty) {
        throw const FormatException('Empty summary must have null text and empty sources');
      }
      return const B23PostSummaryResult(
        status: B23ReadingStatus.empty,
        text: null,
        sources: [],
      );
    }
    if (rawText is! String || rawText.trim().isEmpty) {
      throw const FormatException('Generated summary must contain text');
    }
    return B23PostSummaryResult(
      status: status,
      text: rawText,
      sources: sources,
    );
  }
}

/// 频道摘要引用的单条聊天消息 ID 凭证。
class B23ChannelDigestSourceRef {
  const B23ChannelDigestSourceRef({required this.id});

  final int id;

  /// 校验来源类别必须为 `channel_message` 并提取安全 ID。
  factory B23ChannelDigestSourceRef.fromJson(Map<String, dynamic> json) {
    if (json['kind'] != 'channel_message') {
      throw FormatException('Invalid channel digest source kind: ${json['kind']}');
    }
    return B23ChannelDigestSourceRef(id: _requireSafeId(json['id']));
  }
}

/// 聊天频道近期消息的 AI 摘要响应模型。
class B23ChannelDigestResult {
  const B23ChannelDigestResult({
    required this.status,
    required this.text,
    required this.sources,
  });

  final B23ReadingStatus status;
  final String? text;
  final List<B23ChannelDigestSourceRef> sources;

  /// 从响应信封解码频道摘要，确保 `empty`/`generated` 与 `text`/`sources` 状态严格自洽。
  factory B23ChannelDigestResult.fromEnvelope(Object? envelope) {
    final env = toMap(envelope);
    final data = toMap(env['data']);
    final status = B23ReadingStatus.parse(data['status']);
    final rawSources = data['sources'];
    if (rawSources is! List) {
      throw const FormatException('Expected list in digest sources');
    }
    final sources = rawSources
        .map((e) => B23ChannelDigestSourceRef.fromJson(toMap(e)))
        .toList(growable: false);
    final rawText = data['text'];
    if (status == B23ReadingStatus.empty) {
      if (rawText != null || sources.isNotEmpty) {
        throw const FormatException('Empty digest must have null text and empty sources');
      }
      return const B23ChannelDigestResult(
        status: B23ReadingStatus.empty,
        text: null,
        sources: [],
      );
    }
    if (rawText is! String || rawText.trim().isEmpty) {
      throw const FormatException('Generated digest must contain text');
    }
    return B23ChannelDigestResult(
      status: status,
      text: rawText,
      sources: sources,
    );
  }
}

/// 群组知识文档的列表元数据（不含正文内容），其中 `revision` 用于乐观并发控制。
class B23KnowledgeDocMetadata {
  const B23KnowledgeDocMetadata({
    required this.docId,
    required this.groupId,
    required this.title,
    required this.revision,
    required this.createdAt,
    required this.updatedAt,
  });

  final int docId;
  final int groupId;
  final String title;
  final int revision;
  final String createdAt;
  final String updatedAt;

  /// 解析并校验文档元数据字段及安全正整数 ID/修订号。
  factory B23KnowledgeDocMetadata.fromJson(Map<String, dynamic> json) {
    final rev = _requirePositiveInt(json['revision']);
    final title = json['title'];
    final createdAt = json['created_at'];
    final updatedAt = json['updated_at'];
    if (title is! String || createdAt is! String || updatedAt is! String) {
      throw const FormatException('Invalid knowledge doc metadata fields');
    }
    return B23KnowledgeDocMetadata(
      docId: _requireSafeId(json['doc_id']),
      groupId: _requireSafeId(json['group_id']),
      title: title,
      revision: rev,
      createdAt: createdAt,
      updatedAt: updatedAt,
    );
  }
}

/// 群组知识文档完整详情，在元数据基础上包含正文 `content`。
class B23KnowledgeDocDetail extends B23KnowledgeDocMetadata {
  const B23KnowledgeDocDetail({
    required super.docId,
    required super.groupId,
    required super.title,
    required super.revision,
    required super.createdAt,
    required super.updatedAt,
    required this.content,
  });

  final String content;

  /// 复用元数据校验并进一步验证正文 `content` 为字符串。
  factory B23KnowledgeDocDetail.fromJson(Map<String, dynamic> json) {
    final base = B23KnowledgeDocMetadata.fromJson(json);
    final content = json['content'];
    if (content is! String) {
      throw const FormatException('Invalid knowledge doc content');
    }
    return B23KnowledgeDocDetail(
      docId: base.docId,
      groupId: base.groupId,
      title: base.title,
      revision: base.revision,
      createdAt: base.createdAt,
      updatedAt: base.updatedAt,
      content: content,
    );
  }
}

/// 群组知识文档分页列表结果（基于 `before_id` 游标向下翻页）。
class B23KnowledgeDocListResult {
  const B23KnowledgeDocListResult({
    required this.items,
    required this.hasNext,
    required this.nextBeforeId,
  });

  final List<B23KnowledgeDocMetadata> items;
  final bool hasNext;
  final int? nextBeforeId;
}

// 校验并返回 1..b23MaxId 范围内的整数实体 ID。
int _requireSafeId(Object? raw) {
  if (raw is! int || raw < 1 || raw > b23MaxId) {
    throw FormatException('Invalid safe B2.3 id: $raw');
  }
  return raw;
}

// 校验并返回正整数（主要用于版本号 `revision`）。
int _requirePositiveInt(Object? raw) {
  if (raw is! int || raw < 1) {
    throw FormatException('Invalid positive int: $raw');
  }
  return raw;
}

// 校验分页大小落在 1..b23MaxLimit 范围内。
int _requireLimit(int limit) {
  if (limit < 1 || limit > b23MaxLimit) {
    throw RangeError.range(limit, 1, b23MaxLimit, 'limit');
  }
  return limit;
}

// 去除首尾空白并校验文本非空且 UTF-8 编码字节数不超过服务端协议上限。
String _requireNonBlankUtf8(String value, int maxBytes, String fieldName) {
  final trimmed = value.trim();
  final bytes = utf8.encode(trimmed).length;
  if (trimmed.isEmpty || bytes > maxBytes) {
    throw ArgumentError.value(value, fieldName, 'Must be 1..$maxBytes UTF-8 bytes');
  }
  return trimmed;
}

/// B2.3 阅读辅助与群组知识文档业务 API 客户端。
class B23AiReadingApi {
  B23AiReadingApi(this._client);

  final ApiClient _client;

  /// 将输入语言标签大小写不敏感地归一化为 `b23LanguageTags` 中的标准写法。
  static String normalizeLanguageTag(Object? raw) {
    if (raw is! String) {
      throw FormatException('Invalid language tag: $raw');
    }
    final canonical = _canonicalLanguageMap[raw.trim().toLowerCase()];
    if (canonical == null) {
      throw FormatException('Unsupported language tag: $raw');
    }
    return canonical;
  }

  /// 判断异常是否属于服务端功能关闭或暂不可用（HTTP 404/503 或业务码 40401/50301），供 UI 温和降级提示。
  static bool isUnavailableError(Object error) {
    return error is ApiException &&
        (error.statusCode == 404 ||
            error.statusCode == 503 ||
            error.code == 40401 ||
            error.code == 50301);
  }

  /// 判断异常是否为文档修订号并发冲突（HTTP 409 或业务码 40901），供编辑面板触发重载引导。
  static bool isConflictError(Object error) {
    return error is ApiException &&
        (error.statusCode == 409 || error.code == 40901);
  }

  /// 构造并校验翻译请求体：规范化语言标签，限制待译文本为 1..8192 UTF-8 字节。
  static Map<String, dynamic> buildTranslateBody({
    required String text,
    String? sourceLanguage,
    required String targetLanguage,
  }) {
    final normalizedTarget = normalizeLanguageTag(targetLanguage);
    final normalizedText = _requireNonBlankUtf8(
      text,
      b23TranslateMaxBytes,
      'text',
    );
    return <String, dynamic>{
      'text': normalizedText,
      if (sourceLanguage != null && sourceLanguage.trim().isNotEmpty)
        'source_language': normalizeLanguageTag(sourceLanguage),
      'target_language': normalizedTarget,
    };
  }

  /// 构造群组知识文档 PATCH 请求体，必须携带乐观锁 `revision` 且至少提供 `title` 或 `content` 之一。
  static Map<String, dynamic> buildKnowledgePatchBody({
    required int revision,
    String? title,
    String? content,
  }) {
    _requirePositiveInt(revision);
    final body = <String, dynamic>{'revision': revision};
    var count = 0;
    if (title != null) {
      body['title'] = _requireNonBlankUtf8(title, b23DocTitleMaxBytes, 'title');
      count++;
    }
    if (content != null) {
      body['content'] = _requireNonBlankUtf8(
        content,
        b23DocContentMaxBytes,
        'content',
      );
      count++;
    }
    if (count < 1) {
      throw ArgumentError('Knowledge doc patch requires title or content');
    }
    return body;
  }

  /// 解析知识文档列表响应信封（含 `data` 数组与 `meta.has_next` / `meta.next_before_id` 分页游标）。
  static B23KnowledgeDocListResult parseKnowledgeDocListEnvelope(
    Object? envelope,
  ) {
    final env = toMap(envelope);
    final rawData = env['data'];
    if (rawData is! List) {
      throw const FormatException('Expected list in knowledge docs response');
    }
    final meta = toMap(env['meta']);
    final hasNext = meta['has_next'];
    if (hasNext is! bool) {
      throw const FormatException('Expected boolean meta.has_next');
    }
    final rawBefore = meta['next_before_id'];
    final nextBeforeId = rawBefore == null ? null : _requireSafeId(rawBefore);
    return B23KnowledgeDocListResult(
      items: rawData
          .map((e) => B23KnowledgeDocMetadata.fromJson(toMap(e)))
          .toList(growable: false),
      hasNext: hasNext,
      nextBeforeId: nextBeforeId,
    );
  }

  /// 调用 AI 文本翻译接口，借助 `validateSuccessEnvelope` 直接校验完整响应信封并产出结果。
  Future<B23TranslateResult> translateText({
    required String text,
    String? sourceLanguage,
    required String targetLanguage,
    CancelToken? cancelToken,
  }) async {
    final body = buildTranslateBody(
      text: text,
      sourceLanguage: sourceLanguage,
      targetLanguage: targetLanguage,
    );
    B23TranslateResult? parsed;
    await _client.request<dynamic>(
      '/api/v2/ai/translate',
      method: 'POST',
      data: body,
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = B23TranslateResult.fromEnvelope(envelope);
      },
    );
    return parsed!;
  }

  /// 调用帖子 AI 摘要接口，支持通过 `includeComments` 控制是否将评论区一并纳入总结范围。
  Future<B23PostSummaryResult> summarizePost({
    required int postId,
    bool includeComments = false,
    CancelToken? cancelToken,
  }) async {
    _requireSafeId(postId);
    B23PostSummaryResult? parsed;
    await _client.request<dynamic>(
      // 复用 `ApiPaths.posts` 前缀并映射到对应的 `/api/v2/ai/posts/:id/summarize` 端点。
      '${ApiPaths.posts}/$postId/summarize'.replaceFirst('/api/v2/posts', '/api/v2/ai/posts'),
      method: 'POST',
      data: {'include_comments': includeComments},
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = B23PostSummaryResult.fromEnvelope(envelope);
      },
    );
    return parsed!;
  }

  /// 调用聊天频道近期消息 AI 摘要接口，可限定回溯游标 `beforeMessageId` 与消息条数 `limit`。
  Future<B23ChannelDigestResult> digestChannel({
    required int channelId,
    int? beforeMessageId,
    int limit = b23DefaultLimit,
    CancelToken? cancelToken,
  }) async {
    _requireSafeId(channelId);
    _requireLimit(limit);
    if (beforeMessageId != null) _requireSafeId(beforeMessageId);
    B23ChannelDigestResult? parsed;
    await _client.request<dynamic>(
      '/api/v2/ai/chat/channels/$channelId/digest',
      method: 'POST',
      data: <String, dynamic>{
        if (beforeMessageId != null) 'before_message_id': beforeMessageId,
        'limit': limit,
      },
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = B23ChannelDigestResult.fromEnvelope(envelope);
      },
    );
    return parsed!;
  }

  /// 分页列出指定群组的知识文档元数据列表。
  Future<B23KnowledgeDocListResult> listKnowledgeDocs({
    required int groupId,
    int? beforeId,
    int limit = b23DefaultLimit,
    CancelToken? cancelToken,
  }) async {
    _requireSafeId(groupId);
    _requireLimit(limit);
    if (beforeId != null) _requireSafeId(beforeId);
    B23KnowledgeDocListResult? parsed;
    await _client.request<dynamic>(
      '${ApiPaths.groups}/$groupId/knowledge-docs',
      query: <String, dynamic>{
        if (beforeId != null) 'before_id': beforeId,
        'limit': limit,
      },
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = parseKnowledgeDocListEnvelope(envelope);
      },
    );
    return parsed!;
  }

  /// 在指定群组下新建知识文档，前置校验标题（<= 256B）和正文（<= 64KB）UTF-8 长度。
  Future<B23KnowledgeDocDetail> createKnowledgeDoc({
    required int groupId,
    required String title,
    required String content,
    CancelToken? cancelToken,
  }) {
    _requireSafeId(groupId);
    final validTitle = _requireNonBlankUtf8(title, b23DocTitleMaxBytes, 'title');
    final validContent = _requireNonBlankUtf8(
      content,
      b23DocContentMaxBytes,
      'content',
    );
    return _client.requestData<B23KnowledgeDocDetail>(
      '${ApiPaths.groups}/$groupId/knowledge-docs',
      method: 'POST',
      data: {'title': validTitle, 'content': validContent},
      cancelToken: cancelToken,
      decode: (data) => B23KnowledgeDocDetail.fromJson(toMap(data)),
    );
  }

  /// 获取群组内单篇知识文档的完整详情（含正文与最新 `revision`）。
  Future<B23KnowledgeDocDetail> getKnowledgeDoc({
    required int groupId,
    required int docId,
    CancelToken? cancelToken,
  }) {
    _requireSafeId(groupId);
    _requireSafeId(docId);
    return _client.requestData<B23KnowledgeDocDetail>(
      '${ApiPaths.groups}/$groupId/knowledge-docs/$docId',
      cancelToken: cancelToken,
      decode: (data) => B23KnowledgeDocDetail.fromJson(toMap(data)),
    );
  }

  /// 基于乐观锁 `revision` 局部更新群组知识文档，若服务端版本已演进将返回 409 冲突错误。
  Future<B23KnowledgeDocDetail> updateKnowledgeDoc({
    required int groupId,
    required int docId,
    required int revision,
    String? title,
    String? content,
    CancelToken? cancelToken,
  }) {
    _requireSafeId(groupId);
    _requireSafeId(docId);
    final body = buildKnowledgePatchBody(
      revision: revision,
      title: title,
      content: content,
    );
    return _client.requestData<B23KnowledgeDocDetail>(
      '${ApiPaths.groups}/$groupId/knowledge-docs/$docId',
      method: 'PATCH',
      data: body,
      cancelToken: cancelToken,
      decode: (data) => B23KnowledgeDocDetail.fromJson(toMap(data)),
    );
  }

  /// 基于乐观锁 `revision` 删除指定群组知识文档，并返回服务端确认删除的 `doc_id`。
  Future<int> deleteKnowledgeDoc({
    required int groupId,
    required int docId,
    required int revision,
    CancelToken? cancelToken,
  }) async {
    _requireSafeId(groupId);
    _requireSafeId(docId);
    _requirePositiveInt(revision);
    final res = await _client.requestData<Map<String, dynamic>>(
      '${ApiPaths.groups}/$groupId/knowledge-docs/$docId',
      method: 'DELETE',
      query: {'revision': revision},
      cancelToken: cancelToken,
      decode: toMap,
    );
    return _requireSafeId(res['doc_id']);
  }
}
