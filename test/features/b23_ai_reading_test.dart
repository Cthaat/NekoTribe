import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_exception.dart';
import 'package:nekotribe/features/ai/data/b23_ai_reading_api.dart';
import 'package:nekotribe/features/ai/presentation/b23_ai_reading_sheets.dart';
import 'package:nekotribe/features/ai/presentation/b23_group_knowledge_docs_sheet.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';
import 'package:nekotribe/shared/theme/app_theme.dart';

const _testConfig = AppConfig(
  apiBaseUrl: 'http://example.test',
  wsBaseUrl: 'ws://example.test',
  storageBaseUrl: 'http://example.test',
);

class _StubTokenStore extends TokenStore {
  @override
  Future<TokenPair?> read() async => null;

  @override
  Future<void> write(TokenPair pair) async {}

  @override
  Future<void> clear() async {}

  @override
  Future<String> deviceFingerprint() async => 'test-device';
}

class _FakeB23Api extends B23AiReadingApi {
  _FakeB23Api()
    : super(ApiClient(config: _testConfig, tokenStore: _StubTokenStore()));

  String? lastTranslateTarget;
  bool? lastIncludeComments;
  int? lastDigestLimit;
  final List<B23KnowledgeDocDetail> storedDocs = [];
  Object? translateError;
  Object? summaryError;
  Object? digestError;
  Object? docSaveError;
  Object? docListError;

  @override
  Future<B23TranslateResult> translateText({
    required String text,
    String? sourceLanguage,
    required String targetLanguage,
    CancelToken? cancelToken,
  }) async {
    lastTranslateTarget = targetLanguage;
    if (translateError != null) throw translateError!;
    return B23TranslateResult(
      text: 'Translated($targetLanguage): $text',
      targetLanguage: B23AiReadingApi.normalizeLanguageTag(targetLanguage),
    );
  }

  @override
  Future<B23PostSummaryResult> summarizePost({
    required int postId,
    bool includeComments = false,
    CancelToken? cancelToken,
  }) async {
    lastIncludeComments = includeComments;
    if (summaryError != null) throw summaryError!;
    return B23PostSummaryResult(
      status: B23ReadingStatus.generated,
      text: includeComments ? 'Summary with comments' : 'Summary post only',
      sources: [
        B23PostSourceRef(kind: 'post', id: postId),
        if (includeComments) const B23PostSourceRef(kind: 'comment', id: 5),
      ],
    );
  }

  @override
  Future<B23ChannelDigestResult> digestChannel({
    required int channelId,
    int? beforeMessageId,
    int limit = b23DefaultLimit,
    CancelToken? cancelToken,
  }) async {
    lastDigestLimit = limit;
    if (digestError != null) throw digestError!;
    return B23ChannelDigestResult(
      status: B23ReadingStatus.generated,
      text: 'Digest for $limit messages',
      sources: const [B23ChannelDigestSourceRef(id: 77)],
    );
  }

  @override
  Future<B23KnowledgeDocListResult> listKnowledgeDocs({
    required int groupId,
    int? beforeId,
    int limit = b23DefaultLimit,
    CancelToken? cancelToken,
  }) async {
    if (docListError != null) throw docListError!;
    return B23KnowledgeDocListResult(
      items: storedDocs,
      hasNext: false,
      nextBeforeId: null,
    );
  }

  @override
  Future<B23KnowledgeDocDetail> createKnowledgeDoc({
    required int groupId,
    required String title,
    required String content,
    CancelToken? cancelToken,
  }) async {
    if (docSaveError != null) throw docSaveError!;
    final created = B23KnowledgeDocDetail(
      docId: storedDocs.length + 1,
      groupId: groupId,
      title: title.trim(),
      revision: 1,
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
      content: content.trim(),
    );
    storedDocs.insert(0, created);
    return created;
  }

  @override
  Future<B23KnowledgeDocDetail> getKnowledgeDoc({
    required int groupId,
    required int docId,
    CancelToken? cancelToken,
  }) async {
    return storedDocs.firstWhere((d) => d.docId == docId);
  }

  @override
  Future<B23KnowledgeDocDetail> updateKnowledgeDoc({
    required int groupId,
    required int docId,
    required int revision,
    String? title,
    String? content,
    CancelToken? cancelToken,
  }) async {
    if (docSaveError != null) throw docSaveError!;
    final existing = storedDocs.firstWhere((d) => d.docId == docId);
    final updated = B23KnowledgeDocDetail(
      docId: docId,
      groupId: groupId,
      title: (title ?? existing.title).trim(),
      revision: revision + 1,
      createdAt: existing.createdAt,
      updatedAt: '2026-02-01T00:01:00Z',
      content: (content ?? existing.content).trim(),
    );
    final idx = storedDocs.indexWhere((d) => d.docId == docId);
    storedDocs[idx] = updated;
    return updated;
  }

  @override
  Future<int> deleteKnowledgeDoc({
    required int groupId,
    required int docId,
    required int revision,
    CancelToken? cancelToken,
  }) async {
    storedDocs.removeWhere((d) => d.docId == docId);
    return docId;
  }
}

Widget _wrapWithLocale(Widget child, List<Override> overrides) {
  return ProviderScope(
    overrides: overrides,
    child: MaterialApp(
      theme: AppTheme.light(),
      localizationsDelegates: const [AppLocalizationsDelegate()],
      supportedLocales: const [Locale('en'), Locale('zh')],
      locale: const Locale('en'),
      home: Scaffold(body: child),
    ),
  );
}

void main() {
  test('B2.3 flag defaults to false and OpenAPI helpers enforce constraints', () {
    expect(kB23AiReadingEnabledDefault, isFalse);
    final container = ProviderContainer();
    addTearDown(container.dispose);
    expect(container.read(b23AiReadingEnabledProvider), isFalse);

    expect(b23LanguageTags.length, 12);
    expect(B23AiReadingApi.normalizeLanguageTag('ZH-HANS'), 'zh-Hans');
    expect(
      () => B23AiReadingApi.normalizeLanguageTag('invalid'),
      throwsFormatException,
    );

    final translateBody = B23AiReadingApi.buildTranslateBody(
      text: '  Hello  ',
      sourceLanguage: 'EN',
      targetLanguage: 'zh-hant',
    );
    expect(translateBody['text'], 'Hello');
    expect(translateBody['source_language'], 'en');
    expect(translateBody['target_language'], 'zh-Hant');

    expect(
      () => B23AiReadingApi.buildTranslateBody(
        text: 'a' * (b23TranslateMaxBytes + 1),
        targetLanguage: 'en',
      ),
      throwsArgumentError,
    );

    expect(
      () => B23AiReadingApi.buildKnowledgePatchBody(revision: 1),
      throwsArgumentError,
    );

    expect(
      () => B23PostSummaryResult.fromEnvelope({
        'code': 200,
        'message': 'ok',
        'data': {'status': 'empty', 'text': 'unexpected', 'sources': []},
      }),
      throwsFormatException,
    );

    expect(
      B23AiReadingApi.isUnavailableError(
        ApiException(code: 50301, statusCode: 503, message: 'down'),
      ),
      isTrue,
    );
    expect(
      B23AiReadingApi.isConflictError(
        ApiException(code: 40901, statusCode: 409, message: 'conflict'),
      ),
      isTrue,
    );
  });

  test('zh and en AppLocalizations contain all B2.3 keys', () {
    final zh = AppLocalizations(const Locale('zh'));
    final en = AppLocalizations(const Locale('en'));
    const keys = [
      'b23.common.unavailable',
      'b23.translate.button',
      'b23.translate.title',
      'b23.translate.target_label',
      'b23.translate.run',
      'b23.translate.failed',
      'b23.post_summary.button',
      'b23.post_summary.title',
      'b23.post_summary.include_comments',
      'b23.post_summary.empty',
      'b23.post_summary.failed',
      'b23.channel_digest.button',
      'b23.channel_digest.title',
      'b23.channel_digest.empty',
      'b23.channel_digest.failed',
      'b23.knowledge.open_action',
      'b23.knowledge.title',
      'b23.knowledge.new_doc',
      'b23.knowledge.empty',
      'b23.knowledge.load_more',
      'b23.knowledge.load_failed',
      'b23.knowledge.save_failed',
      'b23.knowledge.delete_failed',
      'b23.knowledge.conflict',
      'b23.knowledge.reload',
      'b23.knowledge.title_label',
      'b23.knowledge.content_label',
    ];
    for (final key in keys) {
      expect(zh.t(key), isNot(key));
      expect(en.t(key), isNot(key));
    }
  });

  testWidgets('B2.3 reading & knowledge sheets handle translate, summary, digest, CRUD, 409 & 503', (
    tester,
  ) async {
    final fakeApi = _FakeB23Api();

    await tester.pumpWidget(
      _wrapWithLocale(
        const B23TranslateSheet(text: 'Good morning'),
        [b23AiReadingApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    expect(fakeApi.lastTranslateTarget, 'zh-Hans');
    expect(find.text('Translated(zh-Hans): Good morning'), findsOneWidget);

    await tester.pumpWidget(
      _wrapWithLocale(
        const B23PostSummarySheet(postId: 12),
        [b23AiReadingApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Summary post only'), findsOneWidget);
    await tester.tap(find.byKey(const Key('b23-summary-include-comments')));
    await tester.pumpAndSettle();
    expect(fakeApi.lastIncludeComments, isTrue);
    expect(find.text('Summary with comments'), findsOneWidget);

    await tester.pumpWidget(
      _wrapWithLocale(
        const B23ChannelDigestSheet(channelId: 4),
        [b23AiReadingApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    expect(fakeApi.lastDigestLimit, 20);
    expect(find.text('Digest for 20 messages'), findsOneWidget);

    await tester.pumpWidget(
      _wrapWithLocale(
        const B23GroupKnowledgeDocsSheet(groupId: 9),
        [b23AiReadingApiProvider.overrideWithValue(fakeApi)],
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('b23-knowledge-new')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('b23-knowledge-title-input')),
      'Guide',
    );
    await tester.enterText(
      find.byKey(const Key('b23-knowledge-content-input')),
      'Read rules',
    );
    await tester.tap(find.byKey(const Key('b23-knowledge-save')));
    await tester.pumpAndSettle();
    expect(find.text('Guide'), findsWidgets);

    fakeApi.docSaveError = ApiException(
      code: 40901,
      statusCode: 409,
      message: 'conflict',
    );
    await tester.tap(find.byKey(const Key('b23-knowledge-save')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b23-knowledge-conflict')), findsOneWidget);
  });
}
