package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

const bookmarkCollectionUTC = "SYS_EXTRACT_UTC(SYSTIMESTAMP)"

const bookmarkCollectionReadSQL = `SELECT c.collection_id,c.name,c.description,c.icon_key,c.sort_order,
 NVL(m.item_count,0),CASE WHEN :probe_post=0 THEN NULL ELSE NVL(m.contains_post,0) END,
 TO_CHAR(c.created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
 TO_CHAR(c.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"')
FROM n_bookmark_collections c
LEFT JOIN (
 SELECT i.collection_id,COUNT(*) AS item_count,MAX(CASE WHEN i.post_id=:probe_post THEN 1 ELSE 0 END) AS contains_post
 FROM n_bookmark_collection_items i
 JOIN n_post_bookmarks b ON b.post_id=i.post_id AND b.user_id=i.owner_id
 JOIN v_post_feed_item v ON v.post_id=i.post_id
 WHERE i.owner_id=:user_id AND fn_can_view_post(:user_id,v.post_id)=1
 GROUP BY i.collection_id
) m ON m.collection_id=c.collection_id
WHERE c.owner_id=:user_id AND (:collection_id=0 OR c.collection_id=:collection_id)
ORDER BY c.sort_order,c.collection_id`

func readBookmarkCollections(ctx context.Context, q schemaQueryer, owner, id, probe int64) ([]bookmarkCollection, error) {
	rows, err := q.QueryContext(ctx, bookmarkCollectionReadSQL, sql.Named("user_id", owner), sql.Named("collection_id", id), sql.Named("probe_post", probe))
	if err != nil {
		return nil, bookmarkDBError(err)
	}
	defer rows.Close()
	items := []bookmarkCollection{}
	for rows.Next() {
		var c bookmarkCollection
		var description sql.NullString
		var contained sql.NullInt64
		if err := rows.Scan(&c.ID, &c.Name, &description, &c.Icon, &c.SortOrder, &c.ItemCount, &contained, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, errSessionStore
		}
		c.Description = nullableString(description)
		if contained.Valid {
			value := contained.Int64 == 1
			c.ContainsPost = &value
		}
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		return nil, bookmarkDBError(err)
	}
	return items, nil
}

func (s OracleSessions) ListBookmarkCollections(ctx context.Context, owner, probe int64) ([]bookmarkCollection, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errBookmarkSchema
	}
	defer conn.Close()
	if err := bookmarkSchemaReady(ctx, conn); err != nil {
		return nil, err
	}
	return readBookmarkCollections(ctx, conn, owner, 0, probe)
}

func bookmarkDBError(err error) error {
	if privateMediaSchemaMissing(err) {
		return errBookmarkSchema
	}
	return errSessionStore
}

const bookmarkCollectionOwnerSQL = `SELECT collection_id FROM n_bookmark_collections WHERE owner_id=:user_id AND collection_id=:collection_id`

func lockBookmarkCollection(ctx context.Context, tx *sql.Tx, owner, id int64) error {
	var found int64
	err := tx.QueryRowContext(ctx, bookmarkCollectionOwnerSQL+" FOR UPDATE", sql.Named("user_id", owner), sql.Named("collection_id", id)).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return errBookmarkMissing
	}
	if err != nil {
		return bookmarkDBError(err)
	}
	return nil
}

func startBookmarkCollectionWrite(ctx context.Context, db *sql.DB, owner int64) (*sql.Tx, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, errSessionStore
	}
	if err := bookmarkSchemaReady(ctx, tx); err != nil {
		tx.Rollback()
		return nil, err
	}
	if err := lockBookmarkOwner(ctx, tx, owner); err != nil {
		tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func (s OracleSessions) WriteBookmarkCollection(ctx context.Context, owner, id int64, patch map[string]any, remove bool) (*bookmarkCollection, error) {
	tx, err := startBookmarkCollectionWrite(ctx, s.DB, owner)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var collection *bookmarkCollection
	if id != 0 {
		if err := lockBookmarkCollection(ctx, tx, owner, id); err != nil {
			return nil, err
		}
	}
	if remove {
		const removeCollection = `DELETE FROM n_bookmark_collections WHERE owner_id=:user_id AND collection_id=:collection_id`
		if err := writeOneChatRow(ctx, tx, removeCollection, sql.Named("user_id", owner), sql.Named("collection_id", id)); err != nil {
			return nil, err
		}
	} else {
		id, err = saveBookmarkCollection(ctx, tx, owner, id, patch)
		if err != nil {
			return nil, err
		}
		rows, err := readBookmarkCollections(ctx, tx, owner, id, 0)
		if err != nil {
			return nil, err
		}
		if len(rows) != 1 {
			return nil, errSessionStore
		}
		collection = &rows[0]
	}
	if tx.Commit() != nil {
		return nil, errSessionStore
	}
	return collection, nil
}

func saveBookmarkCollection(ctx context.Context, tx *sql.Tx, owner, id int64, patch map[string]any) (int64, error) {
	user := sql.Named("user_id", owner)
	if name, set := patch["name"]; set {
		const duplicates = `SELECT COUNT(*) FROM n_bookmark_collections WHERE owner_id=:user_id AND name=:name AND collection_id<>:collection_id`
		var count int
		if err := tx.QueryRowContext(ctx, duplicates, user, sql.Named("name", name), sql.Named("collection_id", id)).Scan(&count); err != nil {
			return 0, bookmarkDBError(err)
		}
		if count != 0 {
			return 0, errBookmarkConflict
		}
	}
	create := id == 0
	if create {
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM n_bookmark_collections WHERE owner_id=:user_id`, user).Scan(&count); err != nil {
			return 0, bookmarkDBError(err)
		}
		if count >= 50 {
			return 0, errBookmarkConflict
		}
		if err := tx.QueryRowContext(ctx, `SELECT seq_bookmark_collection_id.NEXTVAL FROM dual`).Scan(&id); err != nil {
			return 0, bookmarkDBError(err)
		}
		if id < 1 || id > 9007199254740991 {
			return 0, errBookmarkSchema
		}
	}
	fields := []string{"collection_id", "owner_id", "created_at", "updated_at"}
	bindings := []string{":collection_id", ":user_id", bookmarkCollectionUTC, bookmarkCollectionUTC}
	assignments := []string{"updated_at=" + bookmarkCollectionUTC}
	args := []any{sql.Named("collection_id", id), user}
	for _, column := range []string{"name", "description", "icon_key", "sort_order"} {
		if value, set := patch[column]; set {
			fields = append(fields, column)
			bindings = append(bindings, ":"+column)
			assignments = append(assignments, column+"=:"+column)
			args = append(args, sql.Named(column, value))
		}
	}
	query := "UPDATE n_bookmark_collections SET " + strings.Join(assignments, ",") + " WHERE collection_id=:collection_id AND owner_id=:user_id"
	if create {
		query = "INSERT INTO n_bookmark_collections (" + strings.Join(fields, ",") + ") VALUES (" + strings.Join(bindings, ",") + ")"
	}
	if err := writeOneChatRow(ctx, tx, query, args...); err != nil {
		return 0, err
	}
	return id, nil
}

func (s OracleSessions) SetBookmarkCollectionItem(ctx context.Context, owner, collection, id int64, assign bool) error {
	tx, err := startBookmarkCollectionWrite(ctx, s.DB, owner)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := lockBookmarkCollection(ctx, tx, owner, collection); err != nil {
		return err
	}
	coll, user, post := sql.Named("collection_id", collection), sql.Named("user_id", owner), sql.Named("post_id", id)
	query := `DELETE FROM n_bookmark_collection_items WHERE collection_id=:collection_id AND owner_id=:user_id AND post_id=:post_id`
	if assign {
		visible, err := bookmarkVisible(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if !visible {
			return errBookmarkMissing
		}
		if _, err := postTxExecute(ctx, tx, insertBookmarkSQL, post, user); err != nil {
			return err
		}
		query = `INSERT INTO n_bookmark_collection_items (collection_id,owner_id,post_id)
SELECT :collection_id,:user_id,:post_id FROM dual WHERE
EXISTS (SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id)
AND NOT EXISTS (SELECT 1 FROM n_bookmark_collection_items WHERE collection_id=:collection_id AND post_id=:post_id)`
	}
	if _, err := tx.ExecContext(ctx, query, coll, user, post); err != nil {
		return bookmarkDBError(err)
	}
	if assign {
		visible, err := bookmarkVisible(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if !visible {
			return errBookmarkMissing
		}
		var found int
		const current = `SELECT 1 FROM n_bookmark_collection_items i JOIN n_post_bookmarks b
ON b.post_id=i.post_id AND b.user_id=i.owner_id
WHERE i.collection_id=:collection_id AND i.owner_id=:user_id AND i.post_id=:post_id`
		if err := tx.QueryRowContext(ctx, current, coll, user, post).Scan(&found); err != nil {
			return bookmarkDBError(err)
		}
	}
	if tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}
