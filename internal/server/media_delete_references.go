package server

import (
	"context"
	"database/sql"
	"errors"
)

// Compare a slash-delimited, exact key suffix. The retired host or prefix may
// be absent from configuration, so a matching historical URL keeps the bytes.
func checkDeleteObjectReferences(ctx context.Context, tx *sql.Tx, media int64, key string, ignore int64) error {
	const tail = `SUBSTR(REGEXP_REPLACE(`
	const suffix = `,'^[[:space:]]+|[[:space:]]+$|[?#].*$'),-(LENGTH(:key)+1))='/'||:key`
	const query = `SELECT 1 FROM dual WHERE EXISTS (SELECT 1 FROM n_media_assets WHERE media_id<>:ignore
AND (media_id=:media OR REPLACE(storage_key,CHR(92),'/')=:key OR REPLACE(medium_storage_key,CHR(92),'/')=:key
OR ` + tail + `thumbnail_url` + suffix + ` OR ` + tail + `public_url` + suffix + `))
OR EXISTS (SELECT 1 FROM n_groups WHERE ` + tail + `avatar_url` + suffix + ` OR ` + tail + `cover_url` + suffix + `)
OR EXISTS (SELECT 1 FROM n_group_posts WHERE INSTR(','||
REGEXP_REPLACE(REGEXP_REPLACE(TRIM(media_urls),'[?#][^,]*'),'[[:space:]]*,[[:space:]]*',',')||',','/'||:key||',')>0)
OR EXISTS (SELECT 1 FROM n_post_media WHERE media_id=:media)
OR EXISTS (SELECT 1 FROM n_chat_message_media WHERE media_id=:media)
OR EXISTS (SELECT 1 FROM n_users WHERE avatar_media_id=:media)`
	var hit int
	err := tx.QueryRowContext(ctx, query, sql.Named("ignore", ignore), sql.Named("media", media), sql.Named("key", key)).Scan(&hit)
	switch {
	case err == nil:
		return errMediaInUse
	case errors.Is(err, sql.ErrNoRows):
		return nil
	default:
		return err
	}
}
