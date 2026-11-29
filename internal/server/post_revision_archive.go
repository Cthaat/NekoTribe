package server

import (
	"context"
	"database/sql"
	"errors"
)

var postRevisionMarkdownPresenceSQL = optionalSchemaPresenceSQL("'N_POST_MARKDOWN'")

func postRevisionMarkdownTable(ctx context.Context, q schemaQueryer) (bool, error) {
	objects, recorded, err := optionalSchemaPresence(ctx, q, postRevisionMarkdownPresenceSQL, "t25-post-markdown")
	if err == nil && len(objects) == 0 && !recorded {
		return false, nil
	}
	if err != nil || len(objects) != 1 || schemaText(objects[0]["OBJECT_TYPE"]) != "TABLE" ||
		checkPostMarkdownSchema(ctx, q) != nil {
		return false, errPostRevisionsUnavailable
	}
	return true, nil
}

type postRevisionChange struct {
	content  sql.NullString
	markdown *string
	changed  bool
}

func planPostRevision(ctx context.Context, tx *sql.Tx, id int64, input PostUpdateInput, cfg postRevisionsConfig) (postRevisionChange, error) {
	var change postRevisionChange
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return change, err
	}
	if err := tx.QueryRowContext(ctx, `SELECT content FROM n_posts WHERE post_id=:post_id`, sql.Named("post_id", id)).Scan(&change.content); err != nil {
		return change, errPostRevisionsUnavailable
	}
	if input.Content == nil && input.markdown == nil {
		return change, nil
	}
	hasMarkdown, err := postRevisionMarkdownTable(ctx, tx)
	if err != nil {
		return change, err
	}
	if !hasMarkdown && input.markdown != nil {
		return change, errPostRevisionsUnavailable
	}
	if hasMarkdown {
		var body string
		err := tx.QueryRowContext(ctx, `SELECT markdown_body FROM n_post_markdown WHERE post_id=:post_id`,
			sql.Named("post_id", id)).Scan(&body)
		switch {
		case err == nil:
			change.markdown = &body
		case !errors.Is(err, sql.ErrNoRows):
			return change, errPostRevisionsUnavailable
		}
	}
	change.changed = postRevisionBodyChanged(change.content, change.markdown, input)
	return change, nil
}

func postRevisionBodyChanged(oldContent sql.NullString, oldMarkdown *string, input PostUpdateInput) bool {
	if input.Content != nil {
		body := *input.Content
		next := sql.NullString{String: body, Valid: body != ""}
		if next != oldContent {
			return true
		}
	}
	if input.markdown == nil {
		return false
	}
	next := input.markdown.body
	if next == nil || oldMarkdown == nil {
		return next != oldMarkdown
	}
	return *next != *oldMarkdown
}

// The caller holds the post row lock. Copy both LOBs inside Oracle so archive
// size and encoding cannot depend on the preview query or VARCHAR bind limits.
func archivePostRevision(ctx context.Context, tx *sql.Tx, id int64, hasMarkdown bool) error {
	markdown := "TO_CLOB(NULL)"
	if hasMarkdown {
		markdown = "(SELECT m.markdown_body FROM n_post_markdown m WHERE m.post_id=p.post_id)"
	}
	const upper = "999999999999999"
	statement := `INSERT INTO n_post_revisions (post_id,revision_no,content,markdown,archived_at)
SELECT p.post_id,p.post_revision_seq+1,p.content,` + markdown + "," + revisionUTC + `
FROM n_posts p WHERE p.post_id=:post_id AND p.post_revision_seq>=0 AND p.post_revision_seq<` + upper
	if err := writeOneChatRow(ctx, tx, statement, sql.Named("post_id", id)); err != nil {
		return errPostRevisionsUnavailable
	}
	return nil
}
