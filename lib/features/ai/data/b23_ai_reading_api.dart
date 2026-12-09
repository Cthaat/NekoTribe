import 'dart:convert';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';

const bool kB23AiReadingEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B23_CLIENT_ENABLED',
  defaultValue: false,
);

const int b23MaxId = 999999999999999;
const int b23TranslateMaxBytes = 8192;
const int b23DocTitleMaxBytes = 256;
const int b23DocContentMaxBytes = 65536;
const int b23DefaultLimit = 20;
const int b23MaxLimit = 50;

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

final Map<String, String> _canonicalLanguageMap = {
  for (final tag in b23LanguageTags) tag.toLowerCase(): tag,
};

enum B23ReadingStatus {
  empty,
  generated;

  static B23ReadingStatus parse(Object? raw) {
    return switch (raw) {
      'empty' => B23ReadingStatus.empty,
      'generated' => B23ReadingStatus.generated,
      _ => throw const FormatException('Invalid B2.3 reading status'),
    };
  }
}

class B23TranslateResult {
  const B23TranslateResult({
    required this.text,
    required this.targetLanguage,
  });

  final String text;
  final String targetLanguage;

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

class B23PostSourceRef {
  const B23PostSourceRef({required this.kind, required this.id});

  final String kind; // 'post' | 'comment'
  final int id;

  factory B23PostSourceRef.fromJson(Map<String, dynamic> json) {
    final kind = json['kind'];
    if (kind != 'post' && kind != 'comment') {
      throw FormatException('Invalid post summary source kind: $kind');
    }
    return B23PostSourceRef(kind: kind as String, id: _requireSafeId(json['id']));
  }
}

class B23PostSummaryResult {
  const B23PostSummaryResult({
    required this.status,
    required this.text,
    required this.sources,
  });

  final B23ReadingStatus status;
  final String? text;
  final List<B23PostSourceRef> sources;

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

class B23ChannelDigestSourceRef {
  const B23ChannelDigestSourceRef({required this.id});

  final int id;

  factory B23ChannelDigestSourceRef.fromJson(Map<String, dynamic> json) {
    if (json['kind'] != 'channel_message') {
      throw FormatException('Invalid channel digest source kind: ${json['kind']}');
    }
    return B23ChannelDigestSourceRef(id: _requireSafeId(json['id']));
  }
}

class B23ChannelDigestResult {
  const B23ChannelDigestResult({
    required this.status,
    required this.text,
    required this.sources,
  });

  final B23ReadingStatus status;
  final String? text;
  final List<B23ChannelDigestSourceRef> sources;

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

int _requireSafeId(Object? raw) {
  if (raw is! int || raw < 1 || raw > b23MaxId) {
    throw FormatException('Invalid safe B2.3 id: $raw');
  }
  return raw;
}

int _requirePositiveInt(Object? raw) {
  if (raw is! int || raw < 1) {
    throw FormatException('Invalid positive int: $raw');
  }
  return raw;
}

int _requireLimit(int limit) {
  if (limit < 1 || limit > b23MaxLimit) {
    throw RangeError.range(limit, 1, b23MaxLimit, 'limit');
  }
  return limit;
}

String _requireNonBlankUtf8(String value, int maxBytes, String fieldName) {
  final trimmed = value.trim();
  final bytes = utf8.encode(trimmed).length;
  if (trimmed.isEmpty || bytes > maxBytes) {
    throw ArgumentError.value(value, fieldName, 'Must be 1..$maxBytes UTF-8 bytes');
  }
  return trimmed;
}

class B23AiReadingApi {
  B23AiReadingApi(this._client);

  final ApiClient _client;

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

  Future<B23PostSummaryResult> summarizePost({
    required int postId,
    bool includeComments = false,
    CancelToken? cancelToken,
  }) async {
    _requireSafeId(postId);
    B23PostSummaryResult? parsed;
    await _client.request<dynamic>(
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
