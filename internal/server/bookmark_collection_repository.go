// bookmark_collection_repository.go 实现书签收藏夹的 Oracle 持久化仓储层：
// 提供带可见性过滤的收藏夹统计与单帖探测读取、基于用户级与收藏夹级行锁的创建/修改/删除（含重名及 50 上限校验），
// 以及将帖子加入或移出收藏夹时的基础书签自动补齐与二次可见性校验。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// bookmarkCollectionUTC 为 Oracle 数据库端 UTC 时间表达式，保证各字段时间口径一致。
const bookmarkCollectionUTC = "SYS_EXTRACT_UTC(SYSTIMESTAMP)"

// bookmarkCollectionReadSQL 查询用户收藏夹详情及每个收藏夹的有效帖子计数：
// 子查询同时关联 n_post_bookmarks、v_post_feed_item 与 fn_can_view_post，排除已取消收藏、删除或无权查看的帖子；
// 当 :probe_post 非 0 时，额外返回该收藏夹是否包含指定帖子。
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

// readBookmarkCollections 读取指定用户的全部（id=0）或单个收藏夹记录；probe>0 时填充每项的 ContainsPost 标志。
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

// ListBookmarkCollections 在同一物理连接上先验证书签收藏夹 Schema 就绪，再返回按 sort_order/collection_id 排序的收藏夹列表。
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

// bookmarkDBError 将 Oracle 缺表/缺对象异常转换为 errBookmarkSchema，其余错误归为 errSessionStore。
func bookmarkDBError(err error) error {
	if privateMediaSchemaMissing(err) {
		return errBookmarkSchema
	}
	return errSessionStore
}

// bookmarkCollectionOwnerSQL 校验目标收藏夹归属于指定用户。
const bookmarkCollectionOwnerSQL = `SELECT collection_id FROM n_bookmark_collections WHERE owner_id=:user_id AND collection_id=:collection_id`

// lockBookmarkCollection 使用 FOR UPDATE 锁定用户指定的收藏夹行，不存在时返回 errBookmarkMissing。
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

// startBookmarkCollectionWrite 开启写事务，先校验 Schema 就绪并锁定拥有者用户行（lockBookmarkOwner），
// 将同一用户的并发收藏夹写操作串行化以保障重名校验与数量上限不变量。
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

// WriteBookmarkCollection 在单一事务内执行收藏夹的新建（id=0）、更新（id>0, remove=false）或删除（remove=true）；
// 非删除分支在落库后同事务回读完整收藏夹摘要返回。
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

// saveBookmarkCollection 执行收藏夹的重名检查、新建配额检查（单用户最多 50 个）、序列取号与动态字段 DML 落库。
func saveBookmarkCollection(ctx context.Context, tx *sql.Tx, owner, id int64, patch map[string]any) (int64, error) {
	user := sql.Named("user_id", owner)
	if name, set := patch["name"]; set {
		// 检查同用户下除当前收藏夹外是否存在重名。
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
		// 序列号须落在 JS Number.MAX_SAFE_INTEGER（2^53-1）范围内，防止前端 JSON 精度丢失。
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

// SetBookmarkCollectionItem 将指定帖子加入（assign=true）或移出（assign=false）目标收藏夹：
// 加入操作会自动幂等补写基础书签表 n_post_bookmarks，并在写入前后两次校验帖子可见性及关联记录一致性，
// 避免并发删帖、变更可见性或取消书签造成孤立的收藏夹成员记录。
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
		// 归入收藏夹隐含“已收藏该帖”，先确保基础书签记录存在。
		if _, err := postTxExecute(ctx, tx, insertBookmarkSQL, post, user); err != nil {
			return err
		}
		// 仅当基础书签存在且收藏夹内尚无该帖时插入，保证重复 PUT 幂等且不破坏外键约束。
		query = `INSERT INTO n_bookmark_collection_items (collection_id,owner_id,post_id)
SELECT :collection_id,:user_id,:post_id FROM dual WHERE
EXISTS (SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id)
AND NOT EXISTS (SELECT 1 FROM n_bookmark_collection_items WHERE collection_id=:collection_id AND post_id=:post_id)`
	}
	if _, err := tx.ExecContext(ctx, query, coll, user, post); err != nil {
		return bookmarkDBError(err)
	}
	if assign {
		// 提交前再次确认帖子仍可见且“书签+收藏夹成员”成对存在，拦截并发删帖或并发取消书签。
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
