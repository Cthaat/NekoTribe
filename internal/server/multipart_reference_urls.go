package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

type mediaDeleteURLContext struct{}

// The shared alias check covers /upload, /uploads and /storage. Also protect
// exact published URLs when the deployment uses its own CDN/public base path.
func checkPublishedURLs(ctx context.Context, tx *sql.Tx, policy StorageURLPolicy, original, medium, thumb string) error {
	const query = `SELECT 1 FROM dual WHERE EXISTS (
SELECT 1 FROM n_groups WHERE REGEXP_REPLACE(TRIM(avatar_url),'[?#].*$') IN (:candidate,:relative)
 OR REGEXP_REPLACE(TRIM(cover_url),'[?#].*$') IN (:candidate,:relative))
OR EXISTS (SELECT 1 FROM
 (SELECT ','||REGEXP_REPLACE(REGEXP_REPLACE(TRIM(media_urls),'[?#][^,]*'),'[[:space:]]*,[[:space:]]*',',')||',' AS urls FROM n_group_posts)
 WHERE INSTR(urls,','||:candidate||',')>0 OR INSTR(urls,','||:relative||',')>0)`
	keys := []string{original}
	if ownedPreviewKey(original, medium, "medium") {
		keys = append(keys, medium)
	}
	if key, err := mediaManagedKey(policy, thumb); err == nil && ownedPreviewKey(original, key, "thumb") {
		keys = append(keys, key)
	}
	for _, key := range keys {
		canonical, e := normalizeAvatarURL(policy, "/storage/"+key)
		if e != nil {
			return errMediaSchema
		}
		base := strings.TrimSuffix(policy.PublicBase, "/")
		if base == "" {
			base = "/storage"
		}
		var inUse int
		e = tx.QueryRowContext(ctx, query, sql.Named("candidate", canonical), sql.Named("relative", base+"/"+key)).Scan(&inUse)
		if e == nil {
			return errMediaInUse
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return errMediaSchema
		}
	}
	return nil
}
