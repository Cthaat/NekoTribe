package server

import (
	"context"
	"database/sql"
	"errors"
)

const bookmarkMembershipSQL = `SELECT 1 FROM n_bookmark_collection_items i
JOIN n_bookmark_collections c ON c.collection_id=i.collection_id AND c.owner_id=i.owner_id
WHERE i.post_id=v.post_id AND i.owner_id=:viewer_id`

func bookmarkListError(query PostListQuery, err error) error {
	if query.BookmarkCollection != 0 && privateMediaSchemaMissing(err) {
		return errBookmarkSchema
	}
	return errSessionStore
}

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
