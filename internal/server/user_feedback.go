package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

var (
	errUserFeedbackSchema      = errors.New("user feedback schema unavailable")
	errUserFeedbackUserMissing = errors.New("user feedback user missing")
)

type userFeedbackRecord struct {
	FeedbackID     int64   `json:"feedback_id"`
	UserID         int64   `json:"user_id"`
	Category       string  `json:"category"`
	Subject        string  `json:"subject"`
	Message        string  `json:"message"`
	PagePath       *string `json:"page_path"`
	ClientPlatform string  `json:"client_platform"`
	Status         string  `json:"status"`
	CreatedAt      string  `json:"created_at"`
}

type parsedUserFeedback struct {
	Category       string
	Subject        string
	Message        string
	PagePath       *string
	ClientPlatform string
}

type userFeedbackStore interface {
	CreateUserFeedback(context.Context, int64, parsedUserFeedback) (userFeedbackRecord, error)
	ListMyUserFeedback(context.Context, int64, SessionPage) ([]userFeedbackRecord, int64, error)
}

func parseUserFeedbackSubmission(body map[string]any) (parsedUserFeedback, error) {
	var out parsedUserFeedback
	cat := "other"
	if raw, exists := body["category"]; exists && raw != nil {
		cat = strings.ToLower(strings.TrimSpace(registrationString(raw)))
	}
	if cat != "bug" && cat != "feature" && cat != "ux" && cat != "other" {
		return out, errors.New("category 仅支持 bug、feature、ux 或 other")
	}

	rawSubject, ok := body["subject"].(string)
	if !ok {
		return out, errors.New("subject 长度须为 1-120 字符")
	}
	subject := strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(rawSubject))
	subjectLen := utf8.RuneCountInString(subject)
	if subjectLen < 1 || subjectLen > 120 {
		return out, errors.New("subject 长度须为 1-120 字符")
	}

	rawMessage, ok := body["message"].(string)
	if !ok {
		return out, errors.New("message 长度须为 5-2000 字符")
	}
	message := strings.TrimSpace(rawMessage)
	msgLen := utf8.RuneCountInString(message)
	if msgLen < 5 || msgLen > 2000 {
		return out, errors.New("message 长度须为 5-2000 字符")
	}

	var pagePath *string
	if raw, exists := body["page_path"]; exists && raw != nil {
		s, isStr := raw.(string)
		if !isStr {
			return out, errors.New("page_path 必须为字符串")
		}
		var b strings.Builder
		for _, r := range s {
			if r >= 0x20 && r != 0x7f {
				b.WriteRune(r)
			}
		}
		cleaned := strings.TrimSpace(b.String())
		if len(cleaned) > 255 {
			return out, errors.New("page_path 长度不能超过 255 字符")
		}
		if cleaned != "" {
			pagePath = &cleaned
		}
	}

	plat := "web"
	if raw, exists := body["client_platform"]; exists && raw != nil {
		plat = strings.ToLower(strings.TrimSpace(registrationString(raw)))
	}
	if plat != "web" && plat != "flutter" && plat != "api" {
		return out, errors.New("client_platform 仅支持 web、flutter 或 api")
	}

	out.Category = cat
	out.Subject = subject
	out.Message = message
	out.PagePath = pagePath
	out.ClientPlatform = plat
	return out, nil
}

func verifyUserFeedbackSchema(ctx context.Context, db schemaQueryer) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.UserFeedbackSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, db, catalog, "user-feedback") != nil {
		return errUserFeedbackSchema
	}
	return nil
}

func (s OracleSessions) CreateUserFeedback(ctx context.Context, user int64, input parsedUserFeedback) (userFeedbackRecord, error) {
	var result userFeedbackRecord
	if user <= 0 {
		return result, errSessionStore
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return result, errSessionStore
	}
	defer conn.Close()
	if err := verifyUserFeedbackSchema(ctx, conn); err != nil {
		return result, err
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return result, errSessionStore
	}
	defer tx.Rollback()

	var existingUser int64
	err = tx.QueryRowContext(ctx, `SELECT user_id FROM n_users WHERE user_id = :user_id AND is_active = 1`, sql.Named("user_id", user)).Scan(&existingUser)
	if errors.Is(err, sql.ErrNoRows) {
		return result, errUserFeedbackUserMissing
	}
	if err != nil {
		return result, errSessionStore
	}

	var feedbackID int64
	if err := tx.QueryRowContext(ctx, `SELECT seq_user_feedback.NEXTVAL FROM dual`).Scan(&feedbackID); err != nil || feedbackID <= 0 {
		return result, errSessionStore
	}

	var pageParam any
	if input.PagePath != nil {
		pageParam = *input.PagePath
	}
	const insertSQL = `INSERT INTO n_user_feedback (
		feedback_id, user_id, category, subject, message, page_path, client_platform, status
	) VALUES (
		:feedback_id, :user_id, :category, :subject, :message, :page_path, :client_platform, 'open'
	)`
	if _, err := tx.ExecContext(ctx, insertSQL,
		sql.Named("feedback_id", feedbackID),
		sql.Named("user_id", user),
		sql.Named("category", input.Category),
		sql.Named("subject", input.Subject),
		sql.Named("message", input.Message),
		sql.Named("page_path", pageParam),
		sql.Named("client_platform", input.ClientPlatform),
	); err != nil {
		return result, errSessionStore
	}

	var rawPage sql.NullString
	var createdAt sql.NullTime
	err = tx.QueryRowContext(ctx,
		`SELECT feedback_id, user_id, category, subject, message, page_path, client_platform, status, created_at
		 FROM n_user_feedback WHERE feedback_id = :feedback_id AND user_id = :user_id`,
		sql.Named("feedback_id", feedbackID),
		sql.Named("user_id", user),
	).Scan(
		&result.FeedbackID, &result.UserID, &result.Category, &result.Subject,
		&result.Message, &rawPage, &result.ClientPlatform, &result.Status, &createdAt,
	)
	if err != nil {
		return userFeedbackRecord{}, errSessionStore
	}
	if rawPage.Valid && rawPage.String != "" {
		v := rawPage.String
		result.PagePath = &v
	}
	if ts := profileDate(createdAt); ts != nil {
		result.CreatedAt = *ts
	}
	if tx.Commit() != nil {
		return userFeedbackRecord{}, errSessionStore
	}
	return result, nil
}

const myFeedbackCountSQL = `SELECT COUNT(*) FROM n_user_feedback WHERE user_id = :user_id`

const myFeedbackListSQL = `SELECT feedback_id, user_id, category, subject, message, page_path, client_platform, status, created_at
FROM (
  SELECT f.feedback_id, f.user_id, f.category, f.subject, f.message, f.page_path, f.client_platform, f.status, f.created_at,
         ROW_NUMBER() OVER (ORDER BY f.created_at DESC, f.feedback_id DESC) AS rn
  FROM n_user_feedback f
  WHERE f.user_id = :user_id
)
WHERE rn > :offset AND rn <= :end_row
ORDER BY rn ASC`

func (s OracleSessions) ListMyUserFeedback(ctx context.Context, user int64, page SessionPage) ([]userFeedbackRecord, int64, error) {
	if user <= 0 {
		return nil, 0, errSessionStore
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer conn.Close()
	if err := verifyUserFeedbackSchema(ctx, conn); err != nil {
		return nil, 0, err
	}

	var total int64
	if err := conn.QueryRowContext(ctx, myFeedbackCountSQL, sql.Named("user_id", user)).Scan(&total); err != nil {
		return nil, 0, errSessionStore
	}

	offset := int64(page.Start) - 1
	if offset < 0 {
		offset = 0
	}
	rows, err := conn.QueryContext(ctx, myFeedbackListSQL,
		sql.Named("user_id", user),
		sql.Named("offset", offset),
		sql.Named("end_row", int64(page.End)),
	)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()

	items := make([]userFeedbackRecord, 0)
	for rows.Next() {
		var rec userFeedbackRecord
		var rawPage sql.NullString
		var createdAt sql.NullTime
		if err := rows.Scan(
			&rec.FeedbackID, &rec.UserID, &rec.Category, &rec.Subject,
			&rec.Message, &rawPage, &rec.ClientPlatform, &rec.Status, &createdAt,
		); err != nil {
			return nil, 0, errSessionStore
		}
		if rawPage.Valid && rawPage.String != "" {
			v := rawPage.String
			rec.PagePath = &v
		}
		if ts := profileDate(createdAt); ts != nil {
			rec.CreatedAt = *ts
		}
		items = append(items, rec)
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return items, total, nil
}

func createUserFeedbackHandler(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	parsed, err := parseUserFeedbackSubmission(body)
	if err != nil {
		respond(w, 400, 40001, err.Error(), nil)
		return
	}
	store, ok := repository.(userFeedbackStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	created, err := store.CreateUserFeedback(r.Context(), user, parsed)
	switch {
	case errors.Is(err, errUserFeedbackUserMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case errors.Is(err, errUserFeedbackSchema):
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, "success", created)
	}
}

func listMyUserFeedbackHandler(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	store, ok := repository.(userFeedbackStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	items, total, err := store.ListMyUserFeedback(r.Context(), user, page)
	switch {
	case errors.Is(err, errUserFeedbackSchema):
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		meta := map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": items, "meta": meta})
	}
}
