// B21 书签收藏夹与帖子编辑修订历史模块：定义收藏夹/修订记录的数据模型、
// 筛选条件、客户端输入校验逻辑以及对应的 REST API 客户端封装。
// 上游供书签管理与帖子修订历史弹窗使用，下游依赖 `ApiClient` 与 `V2Post` 模型。

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/post_models.dart';

/// 控制 B21 收藏夹与修订历史客户端功能的编译期开关（默认开启）。
const bool b21BookmarksRevisionsEnabled = bool.fromEnvironment(
  'NEKOTRIBE_B21_CLIENT_ENABLED',
  defaultValue: true,
);

/// 服务端允许的收藏夹图标键名白名单；未知键名在反序列化时回退为 `bookmark`。
const List<String> b21BookmarkIconKeys = [
  'bookmark',
  'sparkles',
  'code',
  'book',
  'heart',
  'folder',
];

/// 单用户可创建的收藏夹数量上限。
const int b21MaxCollections = 50;
/// 收藏夹名称允许的最大 Unicode 码点数。
const int b21MaxCollectionNameCodePoints = 40;
/// 收藏夹描述允许的最大 Unicode 码点数。
const int b21MaxCollectionDescriptionCodePoints = 160;
/// 收藏夹排序权重 `sortOrder` 允许的最小值。
const int b21MinSortOrder = -100000;
/// 收藏夹排序权重 `sortOrder` 允许的最大值。
const int b21MaxSortOrder = 100000;
/// 拉取帖子修订历史时的默认单页条数。
const int b21DefaultRevisionsLimit = 20;
/// 拉取帖子修订历史时服务端允许的最大单页条数。
const int b21MaxRevisionsLimit = 50;

/// 用户的书签收藏夹实体，对应 `/api/v2/users/me/bookmark-collections` 响应项。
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
  /// 仅当请求列表时传入 `post_id` 才返回，指示该帖子是否已归入本收藏夹。
  final bool? containsPost;
  final String createdAt;
  final String updatedAt;

  /// 生成更新部分可变字段后的收藏夹副本，保留 `collectionId` 与 `createdAt` 不变。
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

  /// 从 JSON 构造收藏夹实体，并对 `icon_key` 执行白名单兜底以防止 UI 渲染未知图标。
  factory V2BookmarkCollection.fromJson(Map<String, dynamic> json) {
    final rawIcon = toStr(json['icon_key'], defaultValue: 'bookmark');
    // 非白名单图标键统一回退为默认书签图标，保证客户端图标映射安全。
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

/// 创建或局部更新（PATCH）书签收藏夹的请求载荷。
///
/// 通过 `hasDescription` 区分“未修改描述（省略字段）”与“显式清空描述（发送 `null`）”。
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
  /// 标记本次载荷是否显式包含 `description` 字段（用于 PATCH 清空描述场景）。
  final bool hasDescription;
  final String? iconKey;
  final int? sortOrder;

  /// 仅序列化已提供的字段，确保 PATCH 请求不会意外覆盖未修改属性。
  Map<String, dynamic> toJson() {
    return {
      if (name != null) 'name': name,
      if (hasDescription || description != null) 'description': description,
      if (iconKey != null) 'icon_key': iconKey,
      if (sortOrder != null) 'sort_order': sortOrder,
    };
  }
}

/// 帖子加入或移出收藏夹后服务端返回的关联状态回执。
class V2BookmarkCollectionItemState {
  const V2BookmarkCollectionItemState({
    required this.postId,
    required this.collectionId,
    required this.inCollection,
    this.isBookmarked,
  });

  final int postId;
  final int collectionId;
  /// 帖子当前是否位于指定收藏夹中。
  final bool inCollection;
  /// 帖子当前的全局收藏状态（移出收藏夹时帖子可能仍保持已收藏状态）。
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

/// 帖子被编辑后归档的单条历史修订快照。
class V2PostRevision {
  const V2PostRevision({
    required this.revisionNo,
    this.content,
    this.markdown,
    required this.archivedAt,
  });

  /// 单调递增的修订版本号。
  final int revisionNo;
  /// 该修订版本保存的纯文本正文（可为空）。
  final String? content;
  /// 该修订版本保存的 Markdown 正文（未启用或为空时为 `null`）。
  final String? markdown;
  /// 该修订版本的归档时间戳字符串。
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

/// 帖子修订历史的游标分页结果，基于 `before_revision_no` 向更早版本翻页。
class V2PostRevisionsPage {
  const V2PostRevisionsPage({
    required this.items,
    required this.hasNext,
    this.nextBeforeRevisionNo,
  });

  final List<V2PostRevision> items;
  /// 仅当服务端声明仍有下一页且游标有效时为 `true`。
  final bool hasNext;
  /// 下一页查询使用的 `before_revision_no` 游标值。
  final int? nextBeforeRevisionNo;
}

/// 书签列表的筛选条件值对象：支持全部、未分类或指定收藏夹三种互斥模式。
class B21BookmarkFilter {
  const B21BookmarkFilter._({
    required this.isAll,
    required this.isUnassigned,
    this.collectionId,
  });

  /// 查询用户全部书签（不传 `collection_id`）。
  const B21BookmarkFilter.all()
    : this._(isAll: true, isUnassigned: false, collectionId: null);

  /// 仅查询未归入任何收藏夹的书签（`collection_id=unassigned`）。
  const B21BookmarkFilter.unassigned()
    : this._(isAll: false, isUnassigned: true, collectionId: null);

  /// 仅查询归属指定收藏夹 `collectionId` 的书签。
  const B21BookmarkFilter.collection(int collectionId)
    : this._(isAll: false, isUnassigned: false, collectionId: collectionId);

  final bool isAll;
  final bool isUnassigned;
  final int? collectionId;

  /// 转换为接口查询参数 `collection_id` 的字符串值；全部或非法 ID 返回 `null`。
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

/// 书签收藏夹表单校验失败原因枚举，与服务端约束保持一致。
enum B21CollectionValidationError {
  nameRequired,
  nameTooLong,
  descriptionTooLong,
  controlChars,
  invalidIcon,
  invalidSortOrder,
  emptyPatch,
}

/// 书签收藏夹输入校验结果，封装规范化后的 `V2BookmarkCollectionInput` 或错误码。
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

/// 检测字符串是否包含 ASCII 控制字符（0x00–0x1F 或 DEL 0x7F），防止注入不可见控制符。
bool _containsAsciiControlChars(String value) {
  for (final unit in value.codeUnits) {
    if ((unit >= 0x00 && unit <= 0x1F) || unit == 0x7F) {
      return true;
    }
  }
  return false;
}

/// 在发往服务端前校验并规范化收藏夹创建/更新输入。
///
/// 按 `runes`（Unicode 码点）计量长度而非 UTF-16 单元数；当 `forUpdate` 为 `true` 时，
/// 允许只提交部分字段，但拒绝没有任何字段变更的空 PATCH。
B21CollectionValidationResult validateB21BookmarkCollectionInput({
  String? name,
  String? description,
  bool includeDescription = false,
  String? iconKey,
  int? sortOrder,
  bool forUpdate = false,
}) {
  // 1. 校验名称：创建场景必填；非空时拒绝控制字符并按 Unicode 码点检查长度上限。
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

  // 2. 校验描述：空白字符串归一为 `null`（用于清空描述），并保留 `hasDescription` 标记。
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

  // 3. 校验图标键名与排序权重范围。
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

  // 4. 更新模式下禁止空载荷请求，避免无意义网络调用。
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

/// B21 书签收藏夹管理与帖子修订历史接口客户端。
class B21BookmarksRevisionsApi {
  B21BookmarksRevisionsApi(this._client);

  final ApiClient _client;

  static const String bookmarkCollectionsPath =
      '/api/v2/users/me/bookmark-collections';

  /// 获取当前用户的收藏夹列表；传入合法 `postId` 时服务端同时返回 `contains_post` 标记。
  Future<List<V2BookmarkCollection>> listCollections({int? postId}) async {
    final list = await _client.requestList<V2BookmarkCollection>(
      bookmarkCollectionsPath,
      query: {if (postId != null && postId >= 1) 'post_id': postId},
      decodeItem: (item) => V2BookmarkCollection.fromJson(toMap(item)),
    );
    return list;
  }

  /// 创建新的书签收藏夹并返回服务端持久化后的实体。
  Future<V2BookmarkCollection> createCollection(V2BookmarkCollectionInput input) {
    return _client.requestData<V2BookmarkCollection>(
      bookmarkCollectionsPath,
      method: 'POST',
      data: input.toJson(),
      decode: (data) => V2BookmarkCollection.fromJson(toMap(data)),
    );
  }

  /// 局部更新指定收藏夹的名称、描述、图标或排序权重。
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

  /// 删除指定收藏夹（仅移除分组关联，不删除已收藏的帖子本身）。
  Future<void> deleteCollection(int collectionId) async {
    await _client.request<void>(
      '$bookmarkCollectionsPath/$collectionId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 将帖子加入指定收藏夹，并返回最新的归属与收藏状态。
  Future<V2BookmarkCollectionItemState> addPostToCollection({
    required int collectionId,
    required int postId,
  }) {
    return _client.requestData<V2BookmarkCollectionItemState>(
      '$bookmarkCollectionsPath/$collectionId/items/$postId',
      method: 'PUT',
      decode: (data) => V2BookmarkCollectionItemState.fromJson(toMap(data)),
    );
  }

  /// 将帖子从指定收藏夹移除，并返回移除后的归属与收藏状态。
  Future<V2BookmarkCollectionItemState> removePostFromCollection({
    required int collectionId,
    required int postId,
  }) {
    return _client.requestData<V2BookmarkCollectionItemState>(
      '$bookmarkCollectionsPath/$collectionId/items/$postId',
      method: 'DELETE',
      decode: (data) => V2BookmarkCollectionItemState.fromJson(toMap(data)),
    );
  }

  /// 按 `filter` 分页获取当前用户的书签帖子列表。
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

  /// 按游标分页查询帖子的编辑修订历史。
  ///
  /// 会将 `limit` 钳制在 `[1, b21MaxRevisionsLimit]`，并在响应信封回调中解析
  /// `meta.has_next` 与 `meta.next_before_revision_no`；只有两者同时有效才标记仍有下一页。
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
      // 在解包 data 之前从外层响应信封提取游标分页元数据。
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
      // 防止服务端返回 has_next=true 但缺少有效游标导致无限重复拉取。
      hasNext: hasNext && nextBeforeRevisionNo != null,
      nextBeforeRevisionNo: nextBeforeRevisionNo,
    );
  }
}
