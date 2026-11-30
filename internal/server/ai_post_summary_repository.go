package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	oracleErrors "github.com/oracle/go-oracledb/v26/oracle/errors"
)

const summaryMaxID int64 = 999999999999999

var (
	errSummaryMissing = errors.New("post summary source unavailable to viewer")
	errSummaryChanged = errors.New("post summary source changed")
)

// Equivalent ordinary-post ACL without invoking the legacy exception-swallowing functions.
const summaryRootSQL = `SELECT p.visibility,NVL(DBMS_LOB.GETLENGTH(p.content),0)
FROM n_posts p JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1 AND a.status='active'
WHERE p.post_id=:post_id AND p.is_deleted=0 AND p.post_type='post'
AND EXISTS (SELECT 1 FROM n_post_stats ps WHERE ps.post_id=p.post_id)
AND (p.author_id=:viewer_id OR (
  NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=p.author_id)
     OR (b.target_user_id=:viewer_id AND b.user_id=p.author_id))
  AND (p.visibility='public'
    OR (p.visibility='followers' AND EXISTS (SELECT 1 FROM n_user_follows f
      WHERE f.follower_id=:viewer_id AND f.following_id=p.author_id AND f.status='active'))
    OR (p.visibility='mentioned' AND EXISTS (SELECT 1 FROM n_post_mentions m
      WHERE m.post_id=p.post_id AND m.mentioned_user_id=:viewer_id)))))`

const summaryCommentSQL = `SELECT c.comment_id,DBMS_LOB.GETLENGTH(c.content)
FROM n_comments c JOIN n_users a ON a.user_id=c.user_id AND a.is_active=1 AND a.status='active'
WHERE c.post_id=:post_id AND c.is_deleted=0 AND EXISTS (SELECT 1 FROM n_comment_stats cs WHERE cs.comment_id=c.comment_id)
AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id)
  OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id))`

type summarySource struct {
	Kind string `json:"kind"`
	ID   int64  `json:"id"`
}

type summaryDependency struct {
	source  summarySource
	version [sha256.Size]byte
	prefix  string
}

type summaryEvidence struct {
	visibility string
	root       summaryDependency
	comments   []summaryDependency
}

type postSummaryStore interface {
	translationSessionStore
	readSummaryEvidence(context.Context, auth.Claims, int64, bool, summaryApproval, *summaryEvidence) (summaryEvidence, error)
}

func (s OracleSessions) readSummaryEvidence(ctx context.Context, claims auth.Claims, id int64, comments bool, approval summaryApproval, prior *summaryEvidence) (summaryEvidence, error) {
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return summaryEvidence{}, err
	}
	defer tx.Rollback()
	var active int
	err = tx.QueryRowContext(ctx, "SELECT 1 FROM n_auth_sessions WHERE "+currentAccessSessionSQL,
		sql.Named("user_id", claims.UserID), sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI)).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return summaryEvidence{}, errTranslationSession
	}
	if err != nil || active != 1 {
		return summaryEvidence{}, errTranslationUnavailable
	}
	post, viewer := sql.Named("post_id", id), sql.Named("viewer_id", claims.UserID)
	var evidence summaryEvidence
	var length int
	err = tx.QueryRowContext(ctx, summaryRootSQL, post, viewer).Scan(&evidence.visibility, &length)
	if errors.Is(err, sql.ErrNoRows) {
		return summaryEvidence{}, errSummaryMissing
	}
	if err != nil {
		return summaryEvidence{}, err
	}
	if !approval.allows(evidence.visibility) {
		return summaryEvidence{}, errTranslationUnavailable
	}
	budget := 524288
	evidence.root, err = readSummaryLOB(ctx, tx, summarySource{"post", id}, id, length, &budget)
	if err != nil {
		return summaryEvidence{}, err
	}
	if prior != nil {
		err = verifySummaryDependencies(ctx, tx, id, viewer, &budget, evidence, *prior)
	} else if comments {
		evidence.comments, err = loadSummaryComments(ctx, tx, id, viewer, &budget)
	}
	if err != nil {
		return summaryEvidence{}, err
	}
	if err := tx.Commit(); err != nil {
		return summaryEvidence{}, err
	}
	return evidence, nil
}

func loadSummaryComments(ctx context.Context, tx *sql.Tx, post int64, viewer sql.NamedArg, budget *int) ([]summaryDependency, error) {
	rows, err := tx.QueryContext(ctx, summaryCommentSQL+" ORDER BY c.created_at DESC,c.comment_id DESC FETCH FIRST 20 ROWS ONLY", sql.Named("post_id", post), viewer)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type candidate struct {
		id     int64
		length int
	}
	var candidates []candidate
	for rows.Next() {
		var item candidate
		if err := rows.Scan(&item.id, &item.length); err != nil {
			return nil, err
		}
		candidates = append(candidates, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	var used []summaryDependency
	for _, item := range candidates {
		row, err := readSummaryLOB(ctx, tx, summarySource{"comment", item.id}, post, item.length, budget)
		if err != nil {
			return nil, err
		}
		if strings.TrimFunc(row.prefix, jsTrimSpace) != "" {
			used = append(used, row)
		}
	}
	return used, nil
}

func verifySummaryDependencies(ctx context.Context, tx *sql.Tx, post int64, viewer sql.NamedArg, budget *int, evidence, prior summaryEvidence) error {
	changed := evidence.visibility != prior.visibility || evidence.root != prior.root
	for _, sent := range prior.comments {
		var id int64
		var length int
		err := tx.QueryRowContext(ctx, summaryCommentSQL+" AND c.comment_id=:comment_id", sql.Named("post_id", post), viewer,
			sql.Named("comment_id", sent.source.ID)).Scan(&id, &length)
		if errors.Is(err, sql.ErrNoRows) {
			return errSummaryMissing
		}
		if err != nil {
			return err
		}
		current, err := readSummaryLOB(ctx, tx, summarySource{"comment", id}, post, length, budget)
		if err != nil {
			return err
		}
		changed = changed || current != sent
	}
	if changed {
		return errSummaryChanged
	}
	return nil
}

// Read bounded VARCHAR2 pieces and advance by the UCS-2 units actually returned.
// This keeps the digest over the full UTF-8 text despite a short model prefix.
func readSummaryLOB(ctx context.Context, tx *sql.Tx, source summarySource, post int64, length int, budget *int) (summaryDependency, error) {
	out := summaryDependency{source: source}
	if source.ID < 1 || source.ID > summaryMaxID || length < 0 || length > 65536 || length > *budget {
		return out, errTranslationUnavailable
	}
	const projection = "SELECT DBMS_LOB.SUBSTR(content,:amount,:offset)"
	statement, maxPrefix := projection+" FROM n_posts WHERE post_id=:post_id", 16384
	args := []any{sql.Named("post_id", post)}
	if source.Kind == "comment" {
		statement, maxPrefix = projection+" FROM n_comments WHERE comment_id=:comment_id AND post_id=:post_id", 2048
		args = append(args, sql.Named("comment_id", source.ID))
	}
	hash := sha256.New()
	prefix := make([]byte, 0, min(length, maxPrefix))
	prefixFull := false
	total := 0
	for offset := 1; offset <= length; {
		amount := min(800, length-offset+1)
		var text string
		read := func(n int) error {
			return tx.QueryRowContext(ctx, statement, append(args, sql.Named("amount", n), sql.Named("offset", offset))...).Scan(&text)
		}
		err := read(amount)
		var oracleError oracleErrors.SQLError
		if amount > 1 && errors.As(err, &oracleError) && oracleError.ErrorCode() == "ORA-22831" {
			err = read(amount - 1)
		}
		if err != nil || text == "" || !utf8.ValidString(text) {
			return out, errTranslationUnavailable
		}
		total += len(text)
		if total > 65536 || total > *budget {
			return out, errTranslationUnavailable
		}
		units := 0
		for _, cp := range text {
			units++
			if cp > 0xffff {
				units++
			}
			if !prefixFull && len(prefix)+utf8.RuneLen(cp) <= maxPrefix {
				prefix = utf8.AppendRune(prefix, cp)
			} else {
				prefixFull = true
			}
		}
		if offset+units-1 > length {
			return out, errTranslationUnavailable
		}
		offset += units
		_, _ = hash.Write([]byte(text))
	}
	*budget -= total
	copy(out.version[:], hash.Sum(nil))
	out.prefix = string(prefix)
	return out, nil
}
