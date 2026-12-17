package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

var (
	errUIPreferencesSchema      = errors.New("ui preferences schema unavailable")
	errUIPreferencesUserMissing = errors.New("ui preferences user missing")
	errUIPreferencesMissing     = errors.New("ui preferences row missing")
)

type userUIPreferences struct {
	UserID         int64  `json:"user_id"`
	ThemeMode      string `json:"theme_mode"`
	FontSize       string `json:"font_size"`
	CompactMode    bool   `json:"compact_mode"`
	MotionFeel     string `json:"motion_feel"`
	GlassIntensity string `json:"glass_intensity"`
	UpdatedAt      string `json:"updated_at"`
}

type uiPreferencesPatch struct {
	Fields map[string]any
}

var uiPreferencesWritableFields = [...]string{
	"theme_mode", "font_size", "compact_mode", "motion_feel", "glass_intensity",
}

type userUIPreferencesStore interface {
	GetUserUIPreferences(context.Context, int64) (userUIPreferences, error)
	PatchUserUIPreferences(context.Context, int64, uiPreferencesPatch) (userUIPreferences, error)
}

func parseUIPreferencesPatch(body map[string]any) (uiPreferencesPatch, error) {
	result := uiPreferencesPatch{Fields: make(map[string]any)}
	if value, exists := body["theme_mode"]; exists {
		mode := strings.TrimSpace(registrationString(value))
		if mode != "light" && mode != "dark" && mode != "system" {
			return result, errors.New("theme_mode 参数错误")
		}
		result.Fields["theme_mode"] = mode
	}
	if value, exists := body["font_size"]; exists {
		size := strings.TrimSpace(registrationString(value))
		if size != "small" && size != "normal" && size != "large" {
			return result, errors.New("font_size 参数错误")
		}
		result.Fields["font_size"] = size
	}
	if value, exists := body["compact_mode"]; exists {
		if readFlag(value) {
			result.Fields["compact_mode"] = 1
		} else {
			result.Fields["compact_mode"] = 0
		}
	}
	if value, exists := body["motion_feel"]; exists {
		feel := strings.TrimSpace(registrationString(value))
		if feel != "crisp" && feel != "silky" && feel != "springy" {
			return result, errors.New("motion_feel 参数错误")
		}
		result.Fields["motion_feel"] = feel
	}
	if value, exists := body["glass_intensity"]; exists {
		intensity := strings.TrimSpace(registrationString(value))
		if intensity != "standard" && intensity != "subtle" {
			return result, errors.New("glass_intensity 参数错误")
		}
		result.Fields["glass_intensity"] = intensity
	}
	return result, nil
}

func uiPreferencesUpdateStatement(user int64, patch uiPreferencesPatch) (string, []any, bool) {
	clauses := make([]string, 0, len(uiPreferencesWritableFields))
	args := []any{sql.Named("user_id", user)}
	for _, field := range uiPreferencesWritableFields {
		if value, present := patch.Fields[field]; present {
			clauses = append(clauses, field+" = :"+field)
			args = append(args, sql.Named(field, value))
		}
	}
	if len(clauses) == 0 {
		return "", nil, false
	}
	return "UPDATE n_user_ui_preferences SET " + strings.Join(clauses, ", ") + ", updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id", args, true
}

func verifyUIPreferencesSchema(ctx context.Context, conn *sql.Conn) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.UIPreferencesSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, conn, catalog, "ui-preferences") != nil {
		return errUIPreferencesSchema
	}
	return nil
}

func (s OracleSessions) GetUserUIPreferences(ctx context.Context, user int64) (userUIPreferences, error) {
	return s.applyUserUIPreferences(ctx, user, nil, verifyUIPreferencesSchema)
}

func (s OracleSessions) PatchUserUIPreferences(ctx context.Context, user int64, patch uiPreferencesPatch) (userUIPreferences, error) {
	return s.applyUserUIPreferences(ctx, user, &patch, verifyUIPreferencesSchema)
}

func (s OracleSessions) applyUserUIPreferences(
	ctx context.Context,
	user int64,
	patch *uiPreferencesPatch,
	verify func(context.Context, *sql.Conn) error,
) (result userUIPreferences, err error) {
	if user <= 0 {
		return result, errSessionStore
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return result, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result = userUIPreferences{}
			err = errSessionStore
		}
	}()
	if verify(ctx, conn) != nil {
		return result, errUIPreferencesSchema
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return result, errSessionStore
	}
	committed := false
	defer func() {
		if !committed {
			rollbackErr := tx.Rollback()
			if rollbackErr != nil && !errors.Is(rollbackErr, sql.ErrTxDone) {
				result = userUIPreferences{}
				err = errSessionStore
			}
		}
	}()
	var lockedUser int64
	err = tx.QueryRowContext(ctx, `SELECT user_id FROM n_users WHERE user_id=:user_id FOR UPDATE`, sql.Named("user_id", user)).Scan(&lockedUser)
	if errors.Is(err, sql.ErrNoRows) {
		return result, errUIPreferencesUserMissing
	}
	if err != nil || lockedUser != user {
		return result, errSessionStore
	}
	const merge = `MERGE INTO n_user_ui_preferences p USING (SELECT :user_id AS user_id FROM dual) src ON (p.user_id = src.user_id) WHEN NOT MATCHED THEN INSERT (user_id) VALUES (src.user_id)`
	if _, err = tx.ExecContext(ctx, merge, sql.Named("user_id", user)); err != nil {
		return result, errSessionStore
	}
	if patch != nil {
		if query, args, ok := uiPreferencesUpdateStatement(user, *patch); ok {
			if _, err = tx.ExecContext(ctx, query, args...); err != nil {
				return result, errSessionStore
			}
		}
	}
	const query = `SELECT user_id,theme_mode,font_size,compact_mode,motion_feel,glass_intensity,updated_at FROM n_user_ui_preferences WHERE user_id=:user_id`
	var themeMode, fontSize, motionFeel, glassIntensity sql.NullString
	var compact sql.NullFloat64
	var updated sql.NullTime
	err = tx.QueryRowContext(ctx, query, sql.Named("user_id", user)).Scan(
		&result.UserID, &themeMode, &fontSize, &compact, &motionFeel, &glassIntensity, &updated,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return userUIPreferences{}, errUIPreferencesMissing
	}
	if err != nil || result.UserID != user {
		return userUIPreferences{}, errSessionStore
	}
	result.ThemeMode = normalizeUIEnum(themeMode.String, "system", "light", "dark", "system")
	result.FontSize = normalizeUIEnum(fontSize.String, "normal", "small", "normal", "large")
	result.CompactMode = compact.Valid && compact.Float64 == 1
	result.MotionFeel = normalizeUIEnum(motionFeel.String, "silky", "crisp", "silky", "springy")
	result.GlassIntensity = normalizeUIEnum(glassIntensity.String, "standard", "standard", "subtle")
	if date := profileDate(updated); date != nil {
		result.UpdatedAt = *date
	}
	if tx.Commit() != nil {
		return userUIPreferences{}, errSessionStore
	}
	committed = true
	return result, nil
}

func normalizeUIEnum(raw, fallback string, allowed ...string) string {
	for _, item := range allowed {
		if raw == item {
			return raw
		}
	}
	return fallback
}

func getUserUIPreferences(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	store, ok := repository.(userUIPreferencesStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	prefs, err := store.GetUserUIPreferences(r.Context(), user)
	writeUIPreferencesResponse(w, prefs, err)
}

func patchUserUIPreferences(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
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
	patch, err := parseUIPreferencesPatch(body)
	if err != nil {
		respond(w, 400, 40001, err.Error(), nil)
		return
	}
	store, ok := repository.(userUIPreferencesStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	prefs, err := store.PatchUserUIPreferences(r.Context(), user, patch)
	writeUIPreferencesResponse(w, prefs, err)
}

func writeUIPreferencesResponse(w http.ResponseWriter, prefs userUIPreferences, err error) {
	switch {
	case errors.Is(err, errUIPreferencesUserMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case errors.Is(err, errUIPreferencesMissing):
		respond(w, 404, 40401, "界面偏好不存在", nil)
	case errors.Is(err, errUIPreferencesSchema):
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, "success", prefs)
	}
}
