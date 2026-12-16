// bookmark_collection_filter.go 提供按书签收藏夹筛选帖子列表的查询辅助：
// 定义收藏夹归属 EXISTS 子查询片段、缺表错误归类逻辑，以及在单一只读事务快照中
// 一致完成 Schema 就绪检查、收藏夹归属校验与帖子分页读取的 filteredBookmarks 方法。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// bookmarkMembershipSQL 供帖子列表查询拼接 EXISTS 条件，确保帖子归属于查看者名下有效的收藏夹条目。
const bookmarkMembershipSQL = `SELECT 1 FROM n_bookmark_collection_items i
JOIN n_bookmark_collections c ON c.collection_id=i.collection_id AND c.owner_id=i.owner_id
WHERE i.post_id=v.post_id AND i.owner_id=:viewer_id`

// bookmarkListError 将收藏夹筛选查询期间的底层缺表/缺列错误归类为 errBookmarkSchema，其余统一回落为 errSessionStore。
func bookmarkListError(query PostListQuery, err error) error {
	if query.BookmarkCollection != 0 && privateMediaSchemaMissing(err) {
		return errBookmarkSchema
	}
	return errSessionStore
}

// filteredBookmarks 在单个只读数据库事务快照内依次校验书签收藏夹 Schema、目标收藏夹归属并拉取筛选分页，
// 保证“收藏夹存在性 -> 过滤总数 -> 当前页数据”处于同一视图；普通未筛选收藏仍走原有读取路径。
// Keep the collection owner check, filtered total and page on one snapshot.
// Ordinary unfiltered posts and bookmarks still take their original read path.
func (s OracleSessions) filteredBookmarks(ctx context.Context, viewer *int64, query PostListQuery) ([]PostDetail, int64, error) {
	if query.Mode != "bookmarks" || viewer == nil {
		return nil, 0, errBookmarkMissing
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, 0, errBookmarkSchema
	}
	defer tx.Rollback()
	if err := bookmarkSchemaReady(ctx, tx); err != nil {
		return nil, 0, err
	}
	// 当按具体收藏夹 ID（>0）筛选时，先确认该收藏夹存在且归属当前查看者；负值保留给“未分类”筛选。
	if query.BookmarkCollection > 0 {
		var id int64
		err := tx.QueryRowContext(ctx, bookmarkCollectionOwnerSQL, sql.Named("user_id", *viewer), sql.Named("collection_id", query.BookmarkCollection)).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, 0, errBookmarkMissing
		}
		if err != nil {
			return nil, 0, bookmarkDBError(err)
		}
	}
	return readPostList(ctx, tx, viewer, query, false)
}
