package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

const channelDigestAudienceSQL = `SELECT c.group_id,c.is_private,
TO_CHAR(gm.joined_at,'` + chatThreadOracleTimestamp + `') ` + chatChannelReadScopeSQL

const channelDigestTimeSQL = `TO_CHAR(m.thread_utc,'` + chatThreadOracleTimestamp + `')`
const channelDigestProjectionSQL = `SELECT m.message_id,m.thread_root_id,` + channelDigestTimeSQL +
	` AS created_utc,TO_CHAR(m.updated_at,'` + chatThreadOracleTimestamp +
	`'),TO_CHAR(m.edited_at,'` + chatThreadOracleTimestamp + `'),m.content FROM visible m`
const channelDigestOrderSQL = ` ORDER BY created_utc DESC,message_id DESC`

type channelDigestRequest struct {
	limit  int
	before int64
}

type channelDigestDependency struct {
	summaryDependency
	root      sql.NullInt64
	createdAt string
	updatedAt string
	editedAt  sql.NullString
}

type channelDigestEvidence struct {
	group    int64
	private  int
	joinedAt string
	beforeAt string
	messages []channelDigestDependency
}

type channelDigestStore interface {
	translationSessionStore
	readChannelDigestEvidence(context.Context, auth.Claims, int64, channelDigestRequest, chatThreadConfig, summaryApproval, func() error, *channelDigestEvidence) (channelDigestEvidence, error)
}

func (s OracleSessions) readChannelDigestEvidence(ctx context.Context, claims auth.Claims, channel int64, query channelDigestRequest, cfg chatThreadConfig, approval summaryApproval, checkApproval func() error, prior *channelDigestEvidence) (channelDigestEvidence, error) {
	var evidence channelDigestEvidence
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return evidence, err
	}
	defer tx.Rollback()
	var active int
	err = tx.QueryRowContext(ctx, "SELECT 1 FROM n_auth_sessions WHERE "+currentAccessSessionSQL,
		sql.Named("user_id", claims.UserID), sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI)).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return evidence, errTranslationSession
	}
	if err != nil || active != 1 {
		return evidence, errTranslationUnavailable
	}
	channelBind := sql.Named("channel_id", channel)
	err = tx.QueryRowContext(ctx, channelDigestAudienceSQL, sql.Named("user_id", claims.UserID), channelBind).
		Scan(&evidence.group, &evidence.private, &evidence.joinedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return evidence, errSummaryMissing
	}
	if err != nil || !validChatReadCursorTime(evidence.joinedAt) || readyChatThread(ctx, tx, cfg) != nil ||
		approval.Purpose != channelDigestOperation || !slices.Contains(approval.GroupIDs, evidence.group) {
		return evidence, errTranslationUnavailable
	}
	// The connection and authorization reads can wait independently of the
	// HTTP handler. Obtain fresh approval before reading a message body.
	if err := checkApproval(); err != nil {
		return evidence, err
	}

	binds := []any{channelBind, sql.Named("group_id", evidence.group), sql.Named("viewer_id", claims.UserID),
		sql.Named("joined_at", evidence.joinedAt), sql.Named("message_offset", cfg.messageOffset),
		sql.Named("membership_offset", cfg.membershipOffset)}
	if query.before != 0 {
		err := tx.QueryRowContext(ctx, "SELECT * FROM ("+chatThreadVisibleSQL+"SELECT "+channelDigestTimeSQL+
			" FROM visible m WHERE m.message_id=:boundary_id)", append(binds, sql.Named("boundary_id", query.before))...).
			Scan(&evidence.beforeAt)
		if errors.Is(err, sql.ErrNoRows) {
			return evidence, errSummaryMissing
		}
		if err != nil || !validChatReadCursorTime(evidence.beforeAt) {
			return evidence, errTranslationUnavailable
		}
	}
	if prior != nil {
		if evidence.group != prior.group {
			return evidence, errSummaryMissing
		}
		err = verifyChannelDigestMessages(ctx, tx, binds, evidence, *prior)
	} else {
		evidence.messages, err = selectChannelDigestMessages(ctx, tx, binds, evidence.beforeAt, query)
	}
	if err != nil {
		return evidence, err
	}
	if err := tx.Commit(); err != nil {
		return evidence, err
	}
	return evidence, nil
}

func selectChannelDigestMessages(ctx context.Context, tx *sql.Tx, binds []any, beforeAt string, query channelDigestRequest) ([]channelDigestDependency, error) {
	scope := ""
	if query.before != 0 {
		// Do the comparison on TIMESTAMP(6), using the boundary resolved from
		// the same authorized CTE. ID is the exclusive secondary key.
		boundaryTime := "TO_TIMESTAMP(:before_at,'" + chatThreadOracleTimestamp + "')"
		scope = " WHERE (m.thread_utc < " + boundaryTime + " OR (m.thread_utc=" + boundaryTime + " AND m.message_id<:before_id))"
		binds = append(binds, sql.Named("before_at", beforeAt), sql.Named("before_id", query.before))
	}
	statement := "SELECT * FROM (" + chatThreadVisibleSQL + channelDigestProjectionSQL + scope +
		" ORDER BY m.thread_utc DESC,m.message_id DESC FETCH FIRST :sample_count ROWS ONLY)" + channelDigestOrderSQL
	rows, err := readChannelDigestMessages(ctx, tx, statement, append(binds, sql.Named("sample_count", query.limit)))
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(rows, func(row channelDigestDependency) bool {
		return strings.TrimFunc(row.prefix, jsTrimSpace) == ""
	}), nil
}

func verifyChannelDigestMessages(ctx context.Context, tx *sql.Tx, binds []any, current, prior channelDigestEvidence) error {
	if len(prior.messages) > 0 {
		placeholders := make([]string, 0, len(prior.messages))
		for i, message := range prior.messages {
			name := "digest_id" + strconv.Itoa(i)
			placeholders = append(placeholders, ":"+name)
			binds = append(binds, sql.Named(name, message.source.ID))
		}
		statement := "SELECT * FROM (" + chatThreadVisibleSQL + channelDigestProjectionSQL +
			" WHERE m.message_id IN (" + strings.Join(placeholders, ",") + "))" + channelDigestOrderSQL
		rechecked, err := readChannelDigestMessages(ctx, tx, statement, binds)
		if err != nil {
			return err
		}
		if len(rechecked) != len(prior.messages) {
			return errSummaryMissing
		}
		if !slices.Equal(rechecked, prior.messages) {
			return errSummaryChanged
		}
	}
	if current.private != prior.private ||
		current.joinedAt != prior.joinedAt || current.beforeAt != prior.beforeAt {
		return errSummaryChanged
	}
	return nil
}

func readChannelDigestMessages(ctx context.Context, tx *sql.Tx, statement string, binds []any) ([]channelDigestDependency, error) {
	rows, err := tx.QueryContext(ctx, statement, binds...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []channelDigestDependency
	budget := 524288
	for rows.Next() {
		var row channelDigestDependency
		var content sql.NullString
		if err := rows.Scan(&row.source.ID, &row.root, &row.createdAt, &row.updatedAt, &row.editedAt, &content); err != nil {
			return nil, err
		}
		text := content.String // n_chat_messages.content is VARCHAR2(4000), read one complete row at a time.
		budget -= len(text)
		if len(result) >= 50 || row.source.ID < 1 || row.source.ID > summaryMaxID || !validChatReadCursorTime(row.createdAt) ||
			!validChatReadCursorTime(row.updatedAt) || row.editedAt.Valid && !validChatReadCursorTime(row.editedAt.String) ||
			len(text) > 65536 || budget < 0 || !utf8.ValidString(text) {
			return nil, errTranslationUnavailable
		}
		row.source.Kind = "channel_message"
		row.version = sha256.Sum256([]byte(text))
		end := min(len(text), 1024)
		for end < len(text) && !utf8.RuneStart(text[end]) {
			end--
		}
		row.prefix = text[:end]
		result = append(result, row)
	}
	return result, rows.Err()
}
