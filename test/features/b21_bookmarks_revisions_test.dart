import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_exception.dart';
import 'package:nekotribe/core/network/api_response.dart';
import 'package:nekotribe/features/posts/data/b21_bookmarks_revisions_api.dart';
import 'package:nekotribe/features/posts/data/posts_api.dart';
import 'package:nekotribe/features/posts/domain/post_models.dart';
import 'package:nekotribe/features/posts/presentation/b21_bookmark_collections_bar.dart';
import 'package:nekotribe/features/posts/presentation/b21_post_revisions_sheet.dart';
import 'package:nekotribe/features/posts/presentation/post_detail_screen.dart';
import 'package:nekotribe/features/users/presentation/account_posts_screen.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';

class _FakeB21Api extends B21BookmarksRevisionsApi {
  _FakeB21Api(TokenStore store)
    : super(
        ApiClient(
          config: const AppConfig(
            apiBaseUrl: 'http://example.test',
            wsBaseUrl: 'ws://example.test',
            storageBaseUrl: 'http://example.test',
          ),
          tokenStore: store,
        ),
      );

  List<V2BookmarkCollection> collections = [
    const V2BookmarkCollection(
      collectionId: 10,
      name: 'Design',
      description: 'Liquid Glass notes',
      iconKey: 'sparkles',
      sortOrder: 0,
      itemCount: 3,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    ),
  ];

  final List<B21BookmarkFilter> recordedFilters = [];
  final List<int?> requestedBeforeRevisions = [];
  Object? nextRevisionsError;
  List<V2PostRevision> page1Revisions = const [
    V2PostRevision(
      revisionNo: 5,
      content: 'Latest archived body',
      markdown: '## Latest',
      archivedAt: '2026-12-08T10:00:00Z',
    ),
  ];
  List<V2PostRevision> page2Revisions = const [
    V2PostRevision(
      revisionNo: 4,
      content: 'Older archived body',
      markdown: null,
      archivedAt: '2026-12-07T09:00:00Z',
    ),
  ];

  @override
  Future<List<V2BookmarkCollection>> listCollections({int? postId}) async =>
      collections;

  @override
  Future<PagedResult<V2Post>> getMyBookmarks({
    int page = 1,
    int size = 20,
    B21BookmarkFilter filter = const B21BookmarkFilter.all(),
  }) async {
    recordedFilters.add(filter);
    return PagedResult(
      items: [
        V2Post.fromJson({
          'post_id': 77,
          'content': 'Filtered bookmarked post',
          'author': {'user_id': 42, 'username': 'mikan'},
          'viewer_state': {'is_bookmarked': true},
        }),
      ],
    );
  }

  @override
  Future<V2PostRevisionsPage> getPostRevisions(
    int postId, {
    int limit = b21DefaultRevisionsLimit,
    int? beforeRevisionNo,
  }) async {
    requestedBeforeRevisions.add(beforeRevisionNo);
    if (nextRevisionsError case final err?) {
      throw err;
    }
    if (beforeRevisionNo == null) {
      return V2PostRevisionsPage(
        items: page1Revisions,
        hasNext: page2Revisions.isNotEmpty,
        nextBeforeRevisionNo: page2Revisions.isNotEmpty ? 5 : null,
      );
    }
    return V2PostRevisionsPage(
      items: page2Revisions,
      hasNext: false,
      nextBeforeRevisionNo: null,
    );
  }
}

class _FakePosts extends PostsApi {
  _FakePosts(TokenStore store)
    : super(
        ApiClient(
          config: const AppConfig(
            apiBaseUrl: 'http://example.test',
            wsBaseUrl: 'ws://example.test',
            storageBaseUrl: 'http://example.test',
          ),
          tokenStore: store,
        ),
      );

  @override
  Future<V2Post> getPost(int postId) async => V2Post.fromJson({
    'post_id': postId,
    'content': 'Sample post body',
    'author': {'user_id': 42, 'username': 'mikan'},
    'viewer_state': {'is_bookmarked': false},
  });

  @override
  Future<PagedResult<V2Post>> getMyBookmarks({int page = 1, int size = 20}) async =>
      PagedResult(
        items: [
          V2Post.fromJson({
            'post_id': 1,
            'content': 'Default bookmarked post',
            'author': {'user_id': 42, 'username': 'mikan'},
            'viewer_state': {'is_bookmarked': true},
          }),
        ],
      );

  @override
  Future<PagedResult<V2Comment>> getComments(
    int postId, {
    int page = 1,
    int size = 20,
    String sort = 'newest',
  }) async => const PagedResult(items: []);

  @override
  Future<PagedResult<V2Post>> getReplies(
    int postId, {
    int page = 1,
    int size = 20,
    String sort = 'newest',
  }) async => const PagedResult(items: []);
}

void main() {
  test('b21BookmarksRevisionsEnabled defaults to true', () {
    expect(b21BookmarksRevisionsEnabled, isTrue);
  });

  test('V2BookmarkCollection, ItemState, and PostRevision parse OpenAPI payloads', () {
    final collection = V2BookmarkCollection.fromJson({
      'collection_id': 12,
      'name': 'Reading',
      'description': null,
      'icon_key': 'book',
      'sort_order': -5,
      'item_count': 4,
      'contains_post': true,
      'created_at': '2026-12-01T00:00:00Z',
      'updated_at': '2026-12-02T00:00:00Z',
    });
    expect(collection.collectionId, 12);
    expect(collection.name, 'Reading');
    expect(collection.description, isNull);
    expect(collection.iconKey, 'book');
    expect(collection.sortOrder, -5);
    expect(collection.itemCount, 4);
    expect(collection.containsPost, isTrue);

    final state = V2BookmarkCollectionItemState.fromJson({
      'post_id': 99,
      'collection_id': 12,
      'in_collection': true,
      'is_bookmarked': true,
    });
    expect(state.postId, 99);
    expect(state.inCollection, isTrue);
    expect(state.isBookmarked, isTrue);

    final revision = V2PostRevision.fromJson({
      'revision_no': 3,
      'content': 'Archived text',
      'markdown': null,
      'archived_at': '2026-12-08T12:00:00Z',
    });
    expect(revision.revisionNo, 3);
    expect(revision.content, 'Archived text');
    expect(revision.markdown, isNull);
  });

  test('validateB21BookmarkCollectionInput enforces OpenAPI limits and normalization', () {
    expect(
      validateB21BookmarkCollectionInput(name: '   ').error,
      B21CollectionValidationError.nameRequired,
    );
    expect(
      validateB21BookmarkCollectionInput(forUpdate: true).error,
      B21CollectionValidationError.emptyPatch,
    );

    final ok40 = String.fromCharCodes(List.filled(40, 0x4E2D));
    final bad41 = String.fromCharCodes(List.filled(41, 0x4E2D));
    final resOk = validateB21BookmarkCollectionInput(
      name: '  $ok40  ',
      description: '   ',
      includeDescription: true,
      iconKey: 'sparkles',
    );
    expect(resOk.isValid, isTrue);
    expect(resOk.value!.name, ok40);
    expect(resOk.value!.description, isNull);
    expect(resOk.value!.toJson().containsKey('description'), isTrue);

    expect(
      validateB21BookmarkCollectionInput(name: bad41).error,
      B21CollectionValidationError.nameTooLong,
    );
    expect(
      validateB21BookmarkCollectionInput(name: 'Ok', description: 'a' * 161).error,
      B21CollectionValidationError.descriptionTooLong,
    );
    expect(
      validateB21BookmarkCollectionInput(name: 'Bad\nName').error,
      B21CollectionValidationError.controlChars,
    );
    expect(
      validateB21BookmarkCollectionInput(name: 'Ok', iconKey: 'star').error,
      B21CollectionValidationError.invalidIcon,
    );
    expect(
      validateB21BookmarkCollectionInput(name: 'Ok', sortOrder: 100001).error,
      B21CollectionValidationError.invalidSortOrder,
    );
  });

  test('B21BookmarkFilter formats queryValue accurately', () {
    expect(const B21BookmarkFilter.all().queryValue, isNull);
    expect(const B21BookmarkFilter.unassigned().queryValue, 'unassigned');
    expect(const B21BookmarkFilter.collection(42).queryValue, '42');
  });

  test('AppLocalizations contains symmetric zh and en B2.1 strings', () {
    final zh = AppLocalizations(const Locale('zh'));
    final en = AppLocalizations(const Locale('en'));
    const keys = [
      'b21.collections.title',
      'b21.collections.all',
      'b21.collections.unassigned',
      'b21.collections.create',
      'b21.collections.refresh',
      'b21.collections.create_title',
      'b21.collections.edit_title',
      'b21.collections.name_label',
      'b21.collections.description_label',
      'b21.collections.delete_title',
      'b21.collections.delete_description',
      'b21.collections.deleted',
      'b21.collections.conflict',
      'b21.collections.unavailable',
      'b21.collections.picker_button',
      'b21.collections.picker_title',
      'b21.collections.empty',
      'b21.collections.validation_name_required',
      'b21.collections.validation_name_too_long',
      'b21.collections.validation_description_too_long',
      'b21.collections.validation_control_chars',
      'b21.collections.validation_invalid',
      'b21.revisions.button',
      'b21.revisions.title',
      'b21.revisions.description',
      'b21.revisions.empty',
      'b21.revisions.not_found',
      'b21.revisions.unavailable',
      'b21.revisions.load_older',
      'b21.revisions.no_text',
    ];
    for (final key in keys) {
      expect(zh.t(key), isNot(key));
      expect(en.t(key), isNot(key));
    }
  });

  testWidgets('B21BookmarkCollectionsBar displays collections and emits filter changes', (
    tester,
  ) async {
    final store = TokenStore();
    final b21 = _FakeB21Api(store);
    B21BookmarkFilter current = const B21BookmarkFilter.all();

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          b21BookmarksRevisionsApiProvider.overrideWithValue(b21),
        ],
        child: MaterialApp(
          locale: const Locale('en'),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          home: Scaffold(
            body: StatefulBuilder(
              builder: (_, setState) => B21BookmarkCollectionsBar(
                selectedFilter: current,
                onFilterChanged: (next) => setState(() => current = next),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Design (3)'), findsOneWidget);
    await tester.tap(find.byKey(const Key('b21-filter-unassigned')));
    await tester.pumpAndSettle();
    expect(current, const B21BookmarkFilter.unassigned());

    await tester.tap(find.byKey(const Key('b21-filter-collection-10')));
    await tester.pumpAndSettle();
    expect(current, const B21BookmarkFilter.collection(10));
    expect(find.text('Liquid Glass notes'), findsOneWidget);
  });

  testWidgets('showB21PostRevisionsSheet supports pagination and unavailable/not-found/empty states', (
    tester,
  ) async {
    final store = TokenStore();
    final b21 = _FakeB21Api(store);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          b21BookmarksRevisionsApiProvider.overrideWithValue(b21),
        ],
        child: MaterialApp(
          locale: const Locale('en'),
          localizationsDelegates: const [AppLocalizationsDelegate()],
          home: Scaffold(
            body: Builder(
              builder: (context) => ElevatedButton(
                onPressed: () => showB21PostRevisionsSheet(context: context, postId: 5),
                child: const Text('Open History'),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Open History'));
    await tester.pumpAndSettle();
    expect(find.text('#5'), findsOneWidget);
    expect(find.text('Latest archived body'), findsOneWidget);
    expect(find.text('## Latest'), findsOneWidget);

    await tester.tap(find.byKey(const Key('b21-revisions-load-older')));
    await tester.pumpAndSettle();
    expect(find.text('#4'), findsOneWidget);
    expect(find.text('Older archived body'), findsOneWidget);
    expect(b21.requestedBeforeRevisions, [null, 5]);

    Navigator.of(tester.element(find.text('#4'))).pop();
    await tester.pumpAndSettle();

    // 503 unavailable state
    b21.nextRevisionsError = ApiException(code: 50301, statusCode: 503, message: 'Schema unready');
    await tester.tap(find.text('Open History'));
    await tester.pumpAndSettle();
    expect(find.text('Edit history service is unavailable.'), findsOneWidget);
    Navigator.of(tester.element(find.text('Edit history service is unavailable.'))).pop();
    await tester.pumpAndSettle();

    // Empty state
    b21.nextRevisionsError = null;
    b21.page1Revisions = const [];
    b21.page2Revisions = const [];
    await tester.tap(find.text('Open History'));
    await tester.pumpAndSettle();
    expect(find.text('No archived edit revisions yet.'), findsOneWidget);
  });

  testWidgets('AccountPostsScreen and PostDetailScreen gate B2.1 UI off by default and show on opt-in', (
    tester,
  ) async {
    final store = TokenStore();
    final posts = _FakePosts(store);
    final b21 = _FakeB21Api(store);

    // Default off on AccountPostsScreen bookmarks
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          postsApiProvider.overrideWithValue(posts),
          b21BookmarksRevisionsApiProvider.overrideWithValue(b21),
          authSessionProvider.overrideWith((_) => AuthSessionController(store)..markLoggedIn()),
        ],
        child: const MaterialApp(
          locale: Locale('en'),
          localizationsDelegates: [AppLocalizationsDelegate()],
          home: AccountPostsScreen(
            kind: AccountPostsKind.bookmarks,
            b21EnabledOverride: false,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(B21BookmarkCollectionsBar), findsNothing);

    // Opt-in enabled on AccountPostsScreen bookmarks
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          postsApiProvider.overrideWithValue(posts),
          b21BookmarksRevisionsApiProvider.overrideWithValue(b21),
          authSessionProvider.overrideWith((_) => AuthSessionController(store)..markLoggedIn()),
        ],
        child: const MaterialApp(
          locale: Locale('en'),
          localizationsDelegates: [AppLocalizationsDelegate()],
          home: AccountPostsScreen(
            kind: AccountPostsKind.bookmarks,
            b21EnabledOverride: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(B21BookmarkCollectionsBar), findsOneWidget);
    expect(find.byKey(const Key('b21-post-collections-1')), findsOneWidget);

    await tester.tap(find.byKey(const Key('b21-filter-collection-10')));
    await tester.pumpAndSettle();
    expect(b21.recordedFilters.last, const B21BookmarkFilter.collection(10));
    expect(find.text('Filtered bookmarked post'), findsOneWidget);

    // Default off on PostDetailScreen
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          postsApiProvider.overrideWithValue(posts),
          b21BookmarksRevisionsApiProvider.overrideWithValue(b21),
          authSessionProvider.overrideWith((_) => AuthSessionController(store)..markLoggedIn()),
        ],
        child: const MaterialApp(
          locale: Locale('en'),
          localizationsDelegates: [AppLocalizationsDelegate()],
          home: PostDetailScreen(postId: 1, b21EnabledOverride: false),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b21-open-collections-button')), findsNothing);
    expect(find.byKey(const Key('b21-open-revisions-button')), findsNothing);

    // Opt-in enabled on PostDetailScreen
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          tokenStoreProvider.overrideWithValue(store),
          postsApiProvider.overrideWithValue(posts),
          b21BookmarksRevisionsApiProvider.overrideWithValue(b21),
          authSessionProvider.overrideWith((_) => AuthSessionController(store)..markLoggedIn()),
        ],
        child: const MaterialApp(
          locale: Locale('en'),
          localizationsDelegates: [AppLocalizationsDelegate()],
          home: PostDetailScreen(postId: 1, b21EnabledOverride: true),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('b21-open-collections-button')), findsOneWidget);
    expect(find.byKey(const Key('b21-open-revisions-button')), findsOneWidget);
  });
}
