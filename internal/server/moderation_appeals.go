// 本文件实现审核申诉管理端点（GET /api/v2/moderation/appeals 与 PATCH /api/v2/moderation/appeals/:id）
// 及其契约加载、分页查询与带行锁的幂等裁决事务。
// 关键不变量：仅具备审核权限的管理员可访问；裁决事务在行锁下推进 pending 申诉状态并同步记录审核审计日志，
// 对相同裁决与回复的重放请求保持幂等，对冲突修改返回 409（errModerationAppealHandled）。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// moderationAppealSpec 对应 contracts.ModerationAppealsContract 契约配置，定义回复字节上限、合法状态/裁决枚举与 SQL 模板。
type moderationAppealSpec struct {
	MaxResponseBytes    int
	Statuses, Decisions []string
	SQL                 map[string]string
}

// moderationAppealsContract 在启动时解析审核申诉契约，契约损坏时立即 panic。
var moderationAppealsContract = func() moderationAppealSpec {
	var spec moderationAppealSpec
	if json.Unmarshal(contracts.ModerationAppealsContract, &spec) != nil {
		panic("invalid moderation appeals contract")
	}
	return spec
}()

// 审核申诉裁决的业务哨兵错误：分别映射为 HTTP 404（不存在）与 409（已被他人以不同结论处理）。
var errModerationAppealMissing = errors.New("moderation appeal missing")
var errModerationAppealHandled = errors.New("moderation appeal handled")

// moderationAppeal 表示对外返回的单条审核申诉记录及其提交用户公开资料。
type moderationAppeal struct {
	ID            int64      `json:"appeal_id"`
	StatementID   int64      `json:"statement_id"`
	User          PublicUser `json:"user"`
	Message       string     `json:"appeal_message"`
	Status        string     `json:"appeal_status"`
	AdminResponse string     `json:"admin_response"`
	CreatedAt     string     `json:"created_at"`
	UpdatedAt     string     `json:"updated_at"`
}

// moderationAppealsStore 抽象审核权限校验、申诉分页列表与申诉裁决的持久化接口。
type moderationAppealsStore interface {
	ModerationAllowed(context.Context, int64, moderationPolicy) (bool, error)
	ListModerationAppeals(context.Context, int64, string, SessionPage, StorageURLPolicy) ([]moderationAppeal, int64, error)
	DecideModerationAppeal(context.Context, int64, int64, string, string, StorageURLPolicy) (moderationAppeal, error)
}

// ModerationAllowed 校验操作者是否满足当前配置的审核管理权限策略。
func (s OracleSessions) ModerationAllowed(ctx context.Context, actor int64, policy moderationPolicy) (bool, error) {
	return checkModerationAccess(ctx, s.DB, actor, policy)
}

// scanModerationAppeal 从联表查询行解析申诉主体、申诉人 PublicUser 与总行数 total，并规范化申诉人头像 URL；
// 当 SQL 返回仅携带总数的空占位行（result.ID == 0）时直接返回零值供外层跳过。
func scanModerationAppeal(row interface{ Scan(...any) error }, policy StorageURLPolicy, total *int64) (moderationAppeal, error) {
	var result moderationAppeal
	var id sql.NullInt64
	var message, status, response, created, updated sql.NullString
	user, err := scanPublicUser(row, &result.ID, &id, &message, &status, &response, &created, &updated, total)
	if err != nil {
		return result, err
	}
	if result.ID == 0 {
		return result, nil
	}
	if user.UserID <= 0 || !id.Valid {
		return result, errSessionStore
	}
	user.AvatarURL, err = normalizeAvatarURL(policy, user.AvatarURL)
	result.StatementID, result.User = id.Int64, user
	result.Message, result.Status, result.AdminResponse = message.String, status.String, response.String
	result.CreatedAt, result.UpdatedAt = created.String, updated.String
	return result, err
}

// ListModerationAppeals 按状态筛选与分页窗口查询审核申诉列表及匹配总数。
func (s OracleSessions) ListModerationAppeals(ctx context.Context, viewer int64, status string, page SessionPage, policy StorageURLPolicy) ([]moderationAppeal, int64, error) {
	rows, err := s.DB.QueryContext(ctx, moderationAppealsContract.SQL["list"], sql.Named("viewer_id", viewer), sql.Named("status", nullablePostString(status)),
		sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	items := []moderationAppeal{}
	var total int64
	for rows.Next() {
		item, err := scanModerationAppeal(rows, policy, &total)
		if err != nil {
			return nil, 0, errSessionStore
		}
		if item.ID > 0 {
			items = append(items, item)
		}
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return items, total, nil
}

// DecideModerationAppeal 在事务内锁定目标申诉并应用审核裁决：
// 若当前为 pending，则更新状态并同步写入 appeal_<status> 审核审计日志；
// 若已处理且现有状态与回复与本次完全一致则幂等返回，否则返回 errModerationAppealHandled 防止覆盖既有裁决。
func (s OracleSessions) DecideModerationAppeal(ctx context.Context, viewer, appeal int64, status, reply string, policy StorageURLPolicy) (moderationAppeal, error) {
	return statementTransaction(ctx, s.DB, func(tx *sql.Tx) (moderationAppeal, error) {
		sqls := moderationAppealsContract.SQL
		id, actor := sql.Named("appeal_id", appeal), sql.Named("viewer_id", viewer)
		var owner int64
		var existing string
		var note sql.NullString
		// 先锁定申诉行，避免多名审核员并发处理同一申诉导致双写审计或状态竞态。
		err := tx.QueryRowContext(ctx, sqls["lock"], id).Scan(&owner, &existing, &note)
		if errors.Is(err, sql.ErrNoRows) {
			return moderationAppeal{}, errModerationAppealMissing
		}
		if err != nil {
			return moderationAppeal{}, errSessionStore
		}
		if existing == "pending" {
			response := sql.Named("response", nullablePostString(reply))
			update, err := tx.ExecContext(ctx, sqls["update"], id, sql.Named("status", status), response)
			if err != nil {
				return moderationAppeal{}, errSessionStore
			}
			if count, err := update.RowsAffected(); err != nil || count != 1 {
				return moderationAppeal{}, errSessionStore
			}
			audit, err := tx.ExecContext(ctx, sqls["audit"], sql.Named("target_id", owner), sql.Named("action", "appeal_"+status),
				actor, sql.Named("reason", "appeal:"+strconv.FormatInt(appeal, 10)), response)
			if err != nil {
				return moderationAppeal{}, errSessionStore
			}
			if count, err := audit.RowsAffected(); err != nil || count != 1 {
				return moderationAppeal{}, errSessionStore
			}
		} else if existing != status || note.String != reply {
			// 已处理且提交内容与既有结论不同，返回冲突错误；若完全一致则直接回读实现请求重试幂等。
			return moderationAppeal{}, errModerationAppealHandled
		}
		var total int64
		result, err := scanModerationAppeal(tx.QueryRowContext(ctx, sqls["read"], actor, id), policy, &total)
		if err != nil || result.ID != appeal {
			return moderationAppeal{}, errSessionStore
		}
		return result, nil
	})
}

// handleModerationAppeals 路由并处理审核申诉列表（GET）与单条申诉裁决（PATCH）请求；
// 路径或方法不匹配时返回 false 交由后续路由继续分发。
func handleModerationAppeals(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	const base = "/api/v2/moderation/appeals"
	path := r.URL.EscapedPath()
	raw, under := strings.CutPrefix(path, base+"/")
	list := path == base && r.Method == http.MethodGet
	patch := under && raw != "" && !strings.Contains(raw, "/") && r.Method == http.MethodPatch
	if !list && !patch {
		return false
	}
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	serverError := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	store, ok := repository.(moderationAppealsStore)
	if !ok {
		serverError()
		return true
	}
	// 统一校验审核员权限，未授权用户禁止查询或操作申诉记录。
	allowed, err := store.ModerationAllowed(r.Context(), viewer, conversationPolicy(config.ModerationAllowAll, config.ModerationAdminAccounts))
	if err != nil {
		serverError()
		return true
	}
	if !allowed {
		respond(w, 403, 40301, "需要审核权限", nil)
		return true
	}
	if list {
		// 状态参数 "all" 表示不限状态；超出契约枚举的未知值安全回退为 "pending"。
		params := parseSessionQuery(r.URL.RawQuery)
		filter := listQueryString(params, "status", "all")
		if filter == "all" {
			filter = ""
		} else if !slices.Contains(moderationAppealsContract.Statuses, filter) {
			filter = "pending"
		}
		page := sessionPagination(params)
		items, total, err := store.ListModerationAppeals(r.Context(), viewer, filter, page, config.Storage)
		if err != nil {
			serverError()
			return true
		}
		if items == nil {
			items = []moderationAppeal{}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "moderation appeals listed", "data": items, "meta": map[string]any{
			"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total),
		}})
		return true
	}
	// PATCH 裁决分支：校验路径 appeal_id、裁决枚举 appeal_status 以及可选 admin_response 字节上限与零字节安全。
	target, decodeErr := url.PathUnescape(raw)
	id, parseErr := strconv.ParseInt(target, 10, 64)
	if decodeErr != nil || parseErr != nil || !publicID.MatchString(target) || id > 9007199254740991 {
		respond(w, 400, 40001, "appeal_id 参数错误", nil)
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return true
	}
	status, _ := body["appeal_status"].(string)
	status = strings.TrimFunc(status, jsTrimSpace)
	if !slices.Contains(moderationAppealsContract.Decisions, status) {
		respond(w, 400, 40001, "appeal_status 参数错误", nil)
		return true
	}
	response := ""
	if value, provided := body["admin_response"]; provided {
		response, ok = value.(string)
		response = strings.TrimFunc(response, jsTrimSpace)
		if !ok || len(response) > moderationAppealsContract.MaxResponseBytes || strings.ContainsRune(response, 0) {
			respond(w, 400, 40001, "admin_response 参数错误", nil)
			return true
		}
	}
	result, err := store.DecideModerationAppeal(r.Context(), viewer, id, status, response, config.Storage)
	switch {
	case errors.Is(err, errModerationAppealMissing):
		respond(w, 404, 40401, "申诉不存在", nil)
	case errors.Is(err, errModerationAppealHandled):
		respond(w, 409, 40901, "申诉已处理", nil)
	case err != nil:
		serverError()
	default:
		respond(w, 200, 200, "appeal updated", result)
	}
	return true
}
