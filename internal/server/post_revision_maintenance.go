package server

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"time"
)

const purgePostRevisionsSQL = `DELETE FROM n_post_revisions
WHERE ROWID IN (
 SELECT rid FROM (
  SELECT ROWID AS rid FROM n_post_revisions WHERE archived_at<=` + revisionUTC + "-" + revisionExpired + `
  ORDER BY archived_at,post_id,revision_no
 ) WHERE ROWNUM<=256
) AND archived_at<=` + revisionUTC + "-" + revisionExpired

func (s OracleSessions) RunPostRevisionSweep(ctx context.Context, cfg RefreshConfig) {
	if !cfg.postRevisions.enabled {
		return
	}
	ctx = context.WithValue(ctx, postRevisionsContext{}, cfg.postRevisions)
	if cfg.bookmarkCatalog != nil {
		ctx = context.WithValue(ctx, bookmarkCatalogContext{}, cfg.bookmarkCatalog)
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			batch, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := s.purgePostRevisions(batch, cfg.postRevisions)
			cancel()
			if err != nil && !errors.Is(err, errPostRevisionsUnavailable) && ctx.Err() == nil {
				log.Print("post revisions sweep incomplete")
			}
		}
	}
}

func (s OracleSessions) purgePostRevisions(ctx context.Context, cfg postRevisionsConfig) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return err
	}
	if _, err := postTxExecute(ctx, tx, purgePostRevisionsSQL); err != nil {
		return err
	}
	if tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

// RunApprovedPostErasure is the local entry for an already-approved operator
// request. It uses the existing authorized Oracle environment.
func RunApprovedPostErasure(ctx context.Context, args []string, lookup func(string) (string, bool)) (int64, error) {
	if len(args) != 2 || args[0] != "--erase-approved-post" {
		return 0, errors.New("usage: nekotribe-go post-revisions --erase-approved-post ID")
	}
	id, ok := bookmarkID(args[1])
	if !ok {
		return 0, errors.New("invalid post ID")
	}
	cfg, err := LoadConfig(lookup)
	if err != nil {
		return 0, err
	}
	db, err := OpenOracle(cfg)
	if err != nil {
		return 0, errSessionStore
	}
	defer CloseOracle(db)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, errSessionStore
	}
	defer tx.Rollback()
	if err := EraseApprovedPostBody(ctx, tx, cfg.Refresh, id); err != nil {
		return 0, err
	}
	if tx.Commit() != nil {
		return 0, errSessionStore
	}
	return id, nil
}

// EraseApprovedPostBody is for an already-authorized management transaction.
// Its caller owns authorization and the commit. The post lock serializes it
// with ordinary edits, and the revision counter survives the erasure.
func EraseApprovedPostBody(ctx context.Context, tx *sql.Tx, config RefreshConfig, id int64) error {
	cfg := config.postRevisions
	cfg.enabled = true
	ctx = context.WithValue(ctx, postRevisionsContext{}, cfg)
	if config.bookmarkCatalog != nil {
		ctx = context.WithValue(ctx, bookmarkCatalogContext{}, config.bookmarkCatalog)
	}
	var found int64
	post := sql.Named("post_id", id)
	err := tx.QueryRowContext(ctx, `SELECT post_id FROM n_posts WHERE post_id=:post_id AND post_type='post' FOR UPDATE`, post).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return errPostReferenceUnavailable
	}
	if err != nil {
		return errSessionStore
	}
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return err
	}
	hasMarkdown, err := postRevisionMarkdownTable(ctx, tx)
	if err != nil {
		return err
	}
	if hasMarkdown {
		removed, err := postTxExecute(ctx, tx, postMarkdown.SQL["remove"], post)
		if err != nil || removed < 0 || removed > 1 {
			return errPostRevisionsUnavailable
		}
	}
	if err := writeOneChatRow(ctx, tx, `UPDATE n_posts SET content=NULL,updated_at=CURRENT_TIMESTAMP WHERE post_id=:post_id`, post); err != nil {
		return err
	}
	_, err = postTxExecute(ctx, tx, `DELETE FROM n_post_revisions WHERE post_id=:post_id`, post)
	return err
}
