package server

import (
	"context"
	"database/sql"
)

type mediaDeleteURLContext struct{}

func checkPublishedURLs(ctx context.Context, tx *sql.Tx, policy StorageURLPolicy, media int64, original, medium, thumb string) error {
	keys := []string{original}
	if ownedPreviewKey(original, medium, "medium") {
		keys = append(keys, medium)
	}
	if key, err := mediaManagedKey(policy, thumb); err == nil && ownedPreviewKey(original, key, "thumb") {
		keys = append(keys, key)
	}
	for _, key := range keys {
		if err := checkDeleteObjectReferences(ctx, tx, media, key, media); err != nil {
			return err
		}
	}
	return nil
}
