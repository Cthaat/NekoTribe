// B2.1 收藏夹分类管理与帖子编辑修订历史客户端：封装个人收藏夹 CRUD、帖子归类管理、
// 按收藏夹筛选收藏列表及帖子历史修订分页查询，同时重导出配套校验与解析工具。
import {
  toV2PagedResult,
  v2Request,
  v2RequestData
} from './client';
import type {
  V2ApiResponse,
  V2PagedResult,
  V2Post
} from '@/types/v2';
import {
  buildMyBookmarksCollectionQuery,
  buildPostRevisionsQuery,
  normalizePostRevisionsEnvelope,
  type B21BookmarkFilter,
  type V2BookmarkCollection,
  type V2BookmarkCollectionInput,
  type V2BookmarkCollectionItemState,
  type V2PostRevisionsMeta,
  type V2PostRevisionsPage
} from '@/utils/b21-bookmarks-revisions';

export * from '@/utils/b21-bookmarks-revisions';

type BookmarkCollectionListQuery = {
  [key: string]: number | undefined;
  post_id?: number;
};

// 查询当前用户的全部收藏夹；传入合法 postId 时附带该帖子在各收藏夹中的收录状态
export async function v2ListBookmarkCollections(
  options: { postId?: number; signal?: AbortSignal } = {}
): Promise<V2BookmarkCollection[]> {
  const query: BookmarkCollectionListQuery =
    Number.isSafeInteger(options.postId) && (options.postId as number) >= 1
      ? { post_id: options.postId }
      : {};
  const list = await v2RequestData<V2BookmarkCollection[], undefined, BookmarkCollectionListQuery>(
    '/api/v2/users/me/bookmark-collections',
    {
      method: 'GET',
      ...(Object.keys(query).length > 0 ? { query } : {}),
      signal: options.signal
    }
  );
  if (!Array.isArray(list)) {
    throw new Error('Invalid bookmark collections response');
  }
  return list;
}

// 创建新的个人收藏夹，并校验返回的 collection_id 为合法正整数
export async function v2CreateBookmarkCollection(
  payload: V2BookmarkCollectionInput
): Promise<V2BookmarkCollection> {
  const created = await v2RequestData<V2BookmarkCollection, V2BookmarkCollectionInput>(
    '/api/v2/users/me/bookmark-collections',
    {
      method: 'POST',
      body: payload
    }
  );
  if (!created || !Number.isSafeInteger(created.collection_id) || created.collection_id < 1) {
    throw new Error('Invalid created bookmark collection response');
  }
  return created;
}

// 更新指定收藏夹的名称/描述等元数据，并断言回执 ID 与目标一致
export async function v2UpdateBookmarkCollection(
  collectionId: number,
  payload: V2BookmarkCollectionInput
): Promise<V2BookmarkCollection> {
  const updated = await v2RequestData<V2BookmarkCollection, V2BookmarkCollectionInput>(
    `/api/v2/users/me/bookmark-collections/${collectionId}`,
    {
      method: 'PATCH',
      body: payload
    }
  );
  if (!updated || updated.collection_id !== collectionId) {
    throw new Error('Invalid updated bookmark collection response');
  }
  return updated;
}

// 删除指定收藏夹（帖子本身的收藏关系按后端规则保留或归入未分类）
export async function v2DeleteBookmarkCollection(collectionId: number): Promise<void> {
  await v2Request<null>(`/api/v2/users/me/bookmark-collections/${collectionId}`, {
    method: 'DELETE'
  });
}

// 将指定帖子加入收藏夹，并强校验回执的 collection_id、post_id 及 in_collection === true
export async function v2AddPostToBookmarkCollection(
  collectionId: number,
  postId: number
): Promise<V2BookmarkCollectionItemState> {
  const state = await v2RequestData<V2BookmarkCollectionItemState>(
    `/api/v2/users/me/bookmark-collections/${collectionId}/items/${postId}`,
    { method: 'PUT' }
  );
  if (
    !state ||
    state.collection_id !== collectionId ||
    state.post_id !== postId ||
    state.in_collection !== true
  ) {
    throw new Error('Invalid bookmark collection item state response');
  }
  return state;
}

// 将指定帖子移出收藏夹，并强校验回执的 in_collection === false
export async function v2RemovePostFromBookmarkCollection(
  collectionId: number,
  postId: number
): Promise<V2BookmarkCollectionItemState> {
  const state = await v2RequestData<V2BookmarkCollectionItemState>(
    `/api/v2/users/me/bookmark-collections/${collectionId}/items/${postId}`,
    { method: 'DELETE' }
  );
  if (
    !state ||
    state.collection_id !== collectionId ||
    state.post_id !== postId ||
    state.in_collection !== false
  ) {
    throw new Error('Invalid bookmark collection item removal response');
  }
  return state;
}

// 按收藏夹过滤条件分页查询当前用户收藏的帖子列表
export async function v2ListMyBookmarkedPostsByCollection(options: {
  page?: number;
  pageSize?: number;
  filter?: B21BookmarkFilter;
  signal?: AbortSignal;
} = {}): Promise<V2PagedResult<V2Post>> {
  const query = buildMyBookmarksCollectionQuery(options);
  const response = await v2Request<V2Post[], undefined, typeof query>(
    '/api/v2/users/me/bookmarks',
    {
      method: 'GET',
      query,
      signal: options.signal
    }
  );
  return toV2PagedResult(response);
}

// 按版本号游标分页拉取帖子的编辑修订记录，并通过 normalizePostRevisionsEnvelope 统一校验与归一化分页元数据
export async function v2ListPostRevisions(
  postId: number,
  options: { limit?: number; beforeRevisionNo?: number; signal?: AbortSignal } = {}
): Promise<V2PostRevisionsPage> {
  const query = buildPostRevisionsQuery(options);
  const response = await v2Request<
    unknown,
    undefined,
    typeof query
  >(`/api/v2/posts/${postId}/revisions`, {
    method: 'GET',
    query,
    signal: options.signal
  }) as unknown as Omit<V2ApiResponse<unknown>, 'meta'> & {
    meta: V2PostRevisionsMeta | null;
  };
  return normalizePostRevisionsEnvelope(response);
}
