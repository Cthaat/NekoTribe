package server

import (
	"context"
	"database/sql"
	"errors"
)

type mediaDeleteURLContext struct{}

// The shared alias check covers /upload, /uploads and /storage. Also protect
// exact published URLs when the deployment uses its own CDN/public base path.
func checkPublishedURLs(ctx context.Context, tx *sql.Tx, policy StorageURLPolicy, original, medium, thumb string) error {
	const query = `SELECT 1 FROM dual WHERE EXISTS (SELECT 1 FROM n_groups WHERE TRIM(avatar_url)=:candidate OR TRIM(cover_url)=:candidate) OR EXISTS (SELECT 1 FROM n_group_posts WHERE INSTR(','||REGEXP_REPLACE(TRIM(media_urls),'[[:space:]]*,[[:space:]]*',',')||',',','||:candidate||',')>0)`
	for _, raw := range []string{"/storage/" + original, "/storage/" + medium, thumb} {
		if raw == "" {
			continue
		}
		canonical, e := normalizeAvatarURL(policy, raw)
		if e != nil {
			return errMediaSchema
		}
		var inUse int
		e = tx.QueryRowContext(ctx, query, sql.Named("candidate", canonical)).Scan(&inUse)
		if e == nil {
			return errMediaInUse
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return errMediaSchema
		}
	}
	return nil
}
