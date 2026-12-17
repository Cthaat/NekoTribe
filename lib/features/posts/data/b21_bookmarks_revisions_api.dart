import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/post_models.dart';

const bool b21BookmarksRevisionsEnabled = bool.fromEnvironment(
  'NEKOTRIBE_B21_CLIENT_ENABLED',
  defaultValue: true,
);

const List<String> b21BookmarkIconKeys = [
  'bookmark',
  'sparkles',
  'code',
  'book',
  'heart',
  'folder',
];

const int b21MaxCollections = 50;
const int b21MaxCollectionNameCodePoints = 40;
const int b21MaxCollectionDescriptionCodePoints = 160;
const int b21MinSortOrder = -100000;
const int b21MaxSortOrder = 100000;
const int b21DefaultRevisionsLimit = 20;
const int b21MaxRevisionsLimit = 50;

class V2BookmarkCollection {
  const V2BookmarkCollection({
    required this.collectionId,
    required this.name,
    this.description,
    required this.iconKey,
    required this.sortOrder,
    required this.itemCount,
    this.containsPost,
    required this.createdAt,
    required this.updatedAt,
  });

  final int collectionId;
  final String name;
  final String? description;
  final String iconKey;
  final int sortOrder;
  final int itemCount;
  final bool? containsPost;
  final String createdAt;
  final String updatedAt;

  V2BookmarkCollection copyWith({
    String? name,
    String? description,
    String? iconKey,
    int? sortOrder,
    int? itemCount,
    bool? containsPost,
    String? updatedAt,
  }) {
    return V2BookmarkCollection(
      collectionId: collectionId,
      name: name ?? this.name,
      description: description ?? this.description,
      iconKey: iconKey ?? this.iconKey,
      sortOrder: sortOrder ?? this.sortOrder,
      itemCount: itemCount ?? this.itemCount,
      containsPost: containsPost ?? this.containsPost,
      createdAt: createdAt,
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }

  factory V2BookmarkCollection.fromJson(Map<String, dynamic> json) {
    final rawIcon = toStr(json['icon_key'], defaultValue: 'bookmark');
    final iconKey = b21BookmarkIconKeys.contains(rawIcon) ? rawIcon : 'bookmark';
    return V2BookmarkCollection(
      collectionId: toInt(json['collection_id']) ?? 0,
      name: toStr(json['name']),
      description: toStrOrNull(json['description']),
      iconKey: iconKey,
      sortOrder: toInt(json['sort_order']) ?? 0,
      itemCount: toInt(json['item_count']) ?? 0,
      containsPost: json['contains_post'] is bool
          ? json['contains_post'] as bool
          : null,
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

class V2BookmarkCollectionInput {
  const V2BookmarkCollectionInput({
    this.name,
    this.description,
    this.hasDescription = false,
    this.iconKey,
    this.sortOrder,
  });

  final String? name;
  final String? description;
  final bool hasDescription;
  final String? iconKey;
  final int? sortOrder;

  Map<String, dynamic> toJson() {
    return {
      if (name != null) 'name': name,
      if (hasDescription || description != null) 'description': description,
      if (iconKey != null) 'icon_key': iconKey,
      if (sortOrder != null) 'sort_order': sortOrder,
    };
  }
}

class V2BookmarkCollectionItemState {
  const V2BookmarkCollectionItemState({
    required this.postId,
    required this.collectionId,
    required this.inCollection,
    this.isBookmarked,
  });

  final int postId;
  final int collectionId;
  final bool inCollection;
  final bool? isBookmarked;

  factory V2BookmarkCollectionItemState.fromJson(Map<String, dynamic> json) {
    return V2BookmarkCollectionItemState(
      postId: toInt(json['post_id']) ?? 0,
      collectionId: toInt(json['collection_id']) ?? 0,
      inCollection: toBool(json['in_collection']),
      isBookmarked: json['is_bookmarked'] is bool
          ? json['is_bookmarked'] as bool
          : null,
    );
  }
}

class V2PostRevision {
  const V2PostRevision({
    required this.revisionNo,
    this.content,
    this.markdown,
    required this.archivedAt,
  });

  final int revisionNo;
  final String? content;
  final String? markdown;
  final String archivedAt;

  factory V2PostRevision.fromJson(Map<String, dynamic> json) {
    return V2PostRevision(
      revisionNo: toInt(json['revision_no']) ?? 0,
      content: json['content'] is String ? json['content'] as String : null,
      markdown: json['markdown'] is String ? json['markdown'] as String : null,
      archivedAt: toStr(json['archived_at']),
    );
  }
}

class V2PostRevisionsPage {
  const V2PostRevisionsPage({
    required this.items,
    required this.hasNext,
    this.nextBeforeRevisionNo,
  });

  final List<V2PostRevision> items;
  final bool hasNext;
  final int? nextBeforeRevisionNo;
}

class B21BookmarkFilter {
  const B21BookmarkFilter._({
    required this.isAll,
    required this.isUnassigned,
    this.collectionId,
  });

  const B21BookmarkFilter.all()
    : this._(isAll: true, isUnassigned: false, collectionId: null);

  const B21BookmarkFilter.unassigned()
    : this._(isAll: false, isUnassigned: true, collectionId: null);

  const B21BookmarkFilter.collection(int collectionId)
    : this._(isAll: false, isUnassigned: false, collectionId: collectionId);

  final bool isAll;
  final bool isUnassigned;
  final int? collectionId;

  String? get queryValue {
    if (isAll) return null;
    if (isUnassigned) return 'unassigned';
    final id = collectionId;
    if (id == null || id < 1) return null;
    return '$id';
  }

  @override
  bool operator ==(Object other) {
    return other is B21BookmarkFilter &&
        other.isAll == isAll &&
        other.isUnassigned == isUnassigned &&
        other.collectionId == collectionId;
  }

  @override
  int get hashCode => Object.hash(isAll, isUnassigned, collectionId);
}

enum B21CollectionValidationError {
  nameRequired,
  nameTooLong,
  descriptionTooLong,
  controlChars,
  invalidIcon,
  invalidSortOrder,
  emptyPatch,
}

class B21CollectionValidationResult {
  const B21CollectionValidationResult._({this.value, this.error});

  const B21CollectionValidationResult.ok(V2BookmarkCollectionInput value)
    : this._(value: value);

  const B21CollectionValidationResult.fail(B21CollectionValidationError error)
    : this._(error: error);

  final V2BookmarkCollectionInput? value;
  final B21CollectionValidationError? error;

  bool get isValid => error == null && value != null;
}

bool _containsAsciiControlChars(String value) {
  for (final unit in value.codeUnits) {
    if ((unit >= 0x00 && unit <= 0x1F) || unit == 0x7F) {
      return true;
    }
  }
  return false;
}

B21CollectionValidationResult validateB21BookmarkCollectionInput({
  String? name,
  String? description,
  bool includeDescription = false,
  String? iconKey,
  int? sortOrder,
  bool forUpdate = false,
}) {
  String? normalizedName;
  if (name != null) {
    if (_containsAsciiControlChars(name)) {
      return const B21CollectionValidationResult.fail(
        B21CollectionValidationError.controlChars,
      );
    }
    final trimmed = name.trim();
    final len = trimmed.runes.length;
    if (len < 1) {
      return const B21CollectionValidationResult.fail(
        B21CollectionValidationError.nameRequired,
      );
    }
    if (len > b21MaxCollectionNameCodePoints) {
      return const B21CollectionValidationResult.fail(
        B21CollectionValidationError.nameTooLong,
      );
    }
    normalizedName = trimmed;
  } else if (!forUpdate) {
    return const B21CollectionValidationResult.fail(
      B21CollectionValidationError.nameRequired,
    );
  }

  String? normalizedDescription;
  bool hasDescription = false;
  if (includeDescription || description != null) {
    hasDescription = true;
    if (description != null) {
      if (_containsAsciiControlChars(description)) {
        return const B21CollectionValidationResult.fail(
          B21CollectionValidationError.controlChars,
        );
      }
      final trimmed = description.trim();
      if (trimmed.isEmpty) {
        normalizedDescription = null;
      } else if (trimmed.runes.length > b21MaxCollectionDescriptionCodePoints) {
        return const B21CollectionValidationResult.fail(
          B21CollectionValidationError.descriptionTooLong,
        );
      } else {
        normalizedDescription = trimmed;
      }
    }
  }

  if (iconKey != null && !b21BookmarkIconKeys.contains(iconKey)) {
    return const B21CollectionValidationResult.fail(
      B21CollectionValidationError.invalidIcon,
    );
  }

  if (sortOrder != null &&
      (sortOrder < b21MinSortOrder || sortOrder > b21MaxSortOrder)) {
    return const B21CollectionValidationResult.fail(
      B21CollectionValidationError.invalidSortOrder,
    );
  }

  if (forUpdate &&
      normalizedName == null &&
      !hasDescription &&
      iconKey == null &&
      sortOrder == null) {
    return const B21CollectionValidationResult.fail(
      B21CollectionValidationError.emptyPatch,
    );
  }

  return B21CollectionValidationResult.ok(
    V2BookmarkCollectionInput(
      name: normalizedName,
      description: normalizedDescription,
      hasDescription: hasDescription,
      iconKey: iconKey,
      sortOrder: sortOrder,
    ),
  );
}

class B21BookmarksRevisionsApi {
  B21BookmarksRevisionsApi(this._client);

  final ApiClient _client;

  static const String bookmarkCollectionsPath =
      '/api/v2/users/me/bookmark-collections';

  Future<List<V2BookmarkCollection>> listCollections({int? postId}) async {
    final list = await _client.requestList<V2BookmarkCollection>(
      bookmarkCollectionsPath,
      query: {if (postId != null && postId >= 1) 'post_id': postId},
      decodeItem: (item) => V2BookmarkCollection.fromJson(toMap(item)),
    );
    return list;
  }

  Future<V2BookmarkCollection> createCollection(V2BookmarkCollectionInput input) {
    return _client.requestData<V2BookmarkCollection>(
      bookmarkCollectionsPath,
      method: 'POST',
      data: input.toJson(),
      decode: (data) => V2BookmarkCollection.fromJson(toMap(data)),
    );
  }

  Future<V2BookmarkCollection> updateCollection(
    int collectionId,
    V2BookmarkCollectionInput input,
  ) {
    return _client.requestData<V2BookmarkCollection>(
      '$bookmarkCollectionsPath/$collectionId',
      method: 'PATCH',
      data: input.toJson(),
      decode: (data) => V2BookmarkCollection.fromJson(toMap(data)),
    );
  }

  Future<void> deleteCollection(int collectionId) async {
    await _client.request<void>(
      '$bookmarkCollectionsPath/$collectionId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  Future<V2BookmarkCollectionItemState> addPostToCollection({
    required int collectionId,
    required int postId,
  }) {
    return _client.requestData<V2BookmarkCollectionItemState>(
      '/api/v2/posts/$postId/bookmark-collections/$collectionId',
      method: 'PUT',
      decode: (data) => V2BookmarkCollectionItemState.fromJson(toMap(data)),
    );
  }

  Future<V2BookmarkCollectionItemState> removePostFromCollection({
    required int collectionId,
    required int postId,
  }) {
    return _client.requestData<V2BookmarkCollectionItemState>(
      '/api/v2/posts/$postId/bookmark-collections/$collectionId',
      method: 'DELETE',
      decode: (data) => V2BookmarkCollectionItemState.fromJson(toMap(data)),
    );
  }

  Future<PagedResult<V2Post>> getMyBookmarks({
    int page = 1,
    int size = 20,
    B21BookmarkFilter filter = const B21BookmarkFilter.all(),
  }) {
    final collectionParam = filter.queryValue;
    return _client.requestPaged<V2Post>(
      ApiPaths.usersMeBookmarks,
      query: {
        'page': page,
        'page_size': size,
        if (collectionParam != null) 'collection_id': collectionParam,
      },
      decodeItem: (item) => V2Post.fromJson(toMap(item)),
    );
  }

  Future<V2PostRevisionsPage> getPostRevisions(
    int postId, {
    int limit = b21DefaultRevisionsLimit,
    int? beforeRevisionNo,
  }) async {
    final clampedLimit = limit.clamp(1, b21MaxRevisionsLimit);
    bool hasNext = false;
    int? nextBeforeRevisionNo;
    final response = await _client.request<List<V2PostRevision>>(
      '${ApiPaths.posts}/$postId/revisions',
      query: {
        'limit': clampedLimit,
        if (beforeRevisionNo != null && beforeRevisionNo >= 1)
          'before_revision_no': beforeRevisionNo,
      },
      validateSuccessEnvelope: (envelope) {
        final envMap = toMap(envelope);
        final metaMap = toMap(envMap['meta']);
        hasNext = toBool(metaMap['has_next']);
        final nextRaw = toInt(metaMap['next_before_revision_no']);
        nextBeforeRevisionNo = (nextRaw != null && nextRaw >= 1)
            ? nextRaw
            : null;
      },
      decode: (data) =>
          toList(data, (item) => V2PostRevision.fromJson(toMap(item))),
    );
    return V2PostRevisionsPage(
      items: response.data,
      hasNext: hasNext && nextBeforeRevisionNo != null,
      nextBeforeRevisionNo: nextBeforeRevisionNo,
    );
  }
}
