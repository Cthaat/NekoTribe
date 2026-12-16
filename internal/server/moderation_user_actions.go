// 本文件实现审核端用户账号处置接口（POST /api/v2/moderation/users/{user_id}/actions），
// 支持封禁（ban）、解封（unban）、禁言（mute）、解除禁言（unmute）及审核备注（note）。
// 上下游交互：加载 contracts.ModerationUserActionsContract 契约；与 moderation_publish_policy.go 共享用户行锁，
// 事务内复用 readModerationUsers 回读最新用户视图，提交后通知审核未读及被封/解封用户的未读事件流。
// 关键不变量：禁止自处罚；ban/unban 仅允许作用于正常激活账号或经由审核封禁而停用的账号，防止覆盖非审核原因的停用状态。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// userActionsSpec 对应用户审核动作契约，定义合法动作列表、限制时长上限与默认值、文本字节上限及 SQL 模板。
type userActionsSpec struct {
	Actions                                []string
	MaxDurationHours, DefaultDurationHours int64
	MaxNoteBytes, MaxReasonBytes           int
	SQL                                    map[string]string
}

// moderationUserActions 在初始化时加载并校验用户处置契约，格式错误则 panic。
var moderationUserActions = func() userActionsSpec {
	var spec userActionsSpec
	if err := json.Unmarshal(contracts.ModerationUserActionsContract, &spec); err != nil {
		panic("invalid moderation user actions contract")
	}
	return spec
}()

// 用户处置业务哨兵错误：分别映射为 HTTP 404（用户不存在）与 409（账号当前状态不允许该处置）。
var errModerationUserMissing = errors.New("moderation user missing")
var errModerationUserState = errors.New("moderation account status conflict")

// userActionInput 封装已校验的用户处置请求参数；Hours 为 nil 表示使用默认时长或该动作不涉及时长。
type userActionInput struct {
	ID                   int64
	Action, Note, Reason string
	Hours                *int64
}

// moderationUserActionStore 定义用户审核处置所需的权限检查与事务写入接口。
type moderationUserActionStore interface {
	ModerationAllowed(context.Context, int64, moderationPolicy) (bool, error)
	ModerateUser(context.Context, int64, userActionInput, StorageURLPolicy) (moderationQueueUser, error)
}

// moderationHours 解析并校验处置时长（小时）：接受 [0, MaxDurationHours] 内的非负整数（JSON 数值或纯数字字符串）。
func moderationHours(input any) (int64, bool) {
	max := moderationUserActions.MaxDurationHours
	switch v := input.(type) {
	case float64:
		if v >= 0 && v <= float64(max) && math.Trunc(v) == v {
			return int64(v), true
		}
	case string:
		raw := strings.TrimFunc(v, jsTrimSpace)
		if raw == "" || strings.IndexFunc(raw, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
			return 0, false
		}
		raw = strings.TrimLeft(raw, "0")
		if raw == "" {
			return 0, true
		}
		n, err := strconv.ParseInt(raw, 10, 64)
		if err == nil && n <= max {
			return n, true
		}
	}
	return 0, false
}

// parseUserAction 解析用户处置请求体：校验 action 白名单、可选 reason/note 文本长度及 NUL 字符；
// 仅当 action 为 ban/mute 时解析 duration_hours，且 mute 不允许 0 小时（永久禁言）。
func parseUserAction(body map[string]any, id int64) (userActionInput, string) {
	input := userActionInput{ID: id}
	spec := moderationUserActions
	action, _ := body["action"].(string)
	input.Action = strings.TrimFunc(action, jsTrimSpace)
	if !slices.Contains(spec.Actions, input.Action) {
		return input, "action 参数错误"
	}
	for _, field := range []struct {
		name string
		max  int
		dest *string
	}{
		{"reason", spec.MaxReasonBytes, &input.Reason}, {"note", spec.MaxNoteBytes, &input.Note},
	} {
		if body[field.name] == nil {
			continue
		}
		value, ok := body[field.name].(string)
		value = strings.TrimFunc(value, jsTrimSpace)
		if !ok || len(value) > field.max || strings.ContainsRune(value, 0) {
			return input, field.name + " 参数错误"
		}
		*field.dest = value
	}
	if raw, present := body["duration_hours"]; present && (input.Action == "ban" || input.Action == "mute") {
		h, ok := moderationHours(raw)
		if !ok || input.Action == "mute" && h == 0 {
			return input, "duration_hours 参数错误"
		}
		input.Hours = &h
	}
	return input, ""
}

// ModerateUser 在单事务内锁定目标用户并执行完整的账号审核处置流程：
// 1) 校验账号当前状态是否允许 ban/unban；2) 解析缺省处罚时长；3) 懒创建用户审核案件；
// 4) 按动作切换账号状态、吊销会话、轮换有效限制记录并写入审计日志；5) 事务内回读最新队列项并在提交后广播未读通知。
func (s OracleSessions) ModerateUser(ctx context.Context, viewer int64, input userActionInput, storage StorageURLPolicy) (moderationQueueUser, error) {
	result, err := statementTransaction(ctx, s.DB, func(tx *sql.Tx) (moderationQueueUser, error) {
		var item moderationQueueUser
		spec := moderationUserActions
		key, actor := sql.Named("user_id", input.ID), sql.Named("viewer_id", viewer)
		var actual, active int64
		var state string
		// 先锁定目标用户行，与发帖策略检查及并发审核操作互斥。
		err := tx.QueryRowContext(ctx, spec.SQL["lock"], key).Scan(&actual, &state, &active)
		if errors.Is(err, sql.ErrNoRows) {
			return item, errModerationUserMissing
		}
		if err != nil {
			return item, err
		}
		// ban/unban 状态守卫：允许操作正常激活态账号；若账号已停用，必须确认为审核封禁（suspended+active=0 且存在封禁历史），
		// 避免误将注销、风控锁定等其他非激活态账号通过审核解封重新激活。
		banState := state == "suspended" && active == 0
		if (input.Action == "ban" || input.Action == "unban") && !(state == "active" && active == 1) {
			if !banState {
				return item, errModerationUserState
			}
			var found int64
			err := tx.QueryRowContext(ctx, spec.SQL["banHistory"], key).Scan(&found)
			if errors.Is(err, sql.ErrNoRows) {
				return item, errModerationUserState
			}
			if err != nil {
				return item, err
			}
		}
		// 对 ban/mute 未显式指定时长的情况填充默认值：mute 优先读取动态审核设置且至少 1 小时，否则使用契约默认值。
		adding := input.Action == "ban" || input.Action == "mute"
		if adding && input.Hours == nil {
			hours := spec.DefaultDurationHours
			if input.Action == "mute" {
				var setting sql.NullString
				err := tx.QueryRowContext(ctx, spec.SQL["defaultMute"]).Scan(&setting)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return item, err
				}
				if value, ok := moderationHours(setting.String); ok {
					hours = max(value, int64(1))
				}
			}
			input.Hours = &hours
		}
		var caseID int64
		err = tx.QueryRowContext(ctx, spec.SQL["case"], key).Scan(&caseID)
		if errors.Is(err, sql.ErrNoRows) {
			// 目标用户尚无审核案件时按需创建，确保审计日志始终关联有效 case_id。
			if err := execModerationRow(ctx, tx, spec.SQL["create"], key); err != nil {
				return item, err
			}
			err = tx.QueryRowContext(ctx, spec.SQL["case"], key).Scan(&caseID)
		}
		if err != nil || caseID <= 0 {
			return item, errSessionStore
		}
		// 仅在封禁或对确处于封禁态的账号解封时变更主账号状态；对已活跃账号重复 unban 保持幂等不写主表。
		if input.Action == "ban" || input.Action == "unban" && banState {
			next, nextActive := "active", 1
			if input.Action == "ban" {
				next, nextActive = "suspended", 0
			}
			if err := execModerationRow(ctx, tx, spec.SQL["updateUser"], key, sql.Named("status", next), sql.Named("active", nextActive)); err != nil {
				return item, err
			}
		}
		if input.Action == "ban" {
			// 封禁同时立即吊销该用户全部既有登录会话，强制踢下线。
			if _, err := tx.ExecContext(ctx, spec.SQL["revokeSessions"], key); err != nil {
				return item, err
			}
		}
		var duration sql.NullInt64
		if input.Hours != nil {
			duration = sql.NullInt64{Int64: *input.Hours, Valid: true}
		}
		hours, reason := sql.Named("hours", duration), sql.Named("reason", nullablePostString(input.Reason))
		if input.Action != "note" {
			// 非纯备注动作：先作废同类既有生效限制（ban 与 mute 独立互不干扰），若为新增处罚则插入新限制行。
			kind := "mute"
			if input.Action == "ban" || input.Action == "unban" {
				kind = "ban"
			}
			kindArg := sql.Named("kind", kind)
			if _, err := tx.ExecContext(ctx, spec.SQL["revokeRestriction"], key, actor, kindArg); err != nil {
				return item, err
			}
			if adding {
				if err := execModerationRow(ctx, tx, spec.SQL["addRestriction"], key, actor, kindArg, reason, hours); err != nil {
					return item, err
				}
			}
		}
		if err := execModerationRow(ctx, tx, spec.SQL["audit"], key, actor, sql.Named("case_id", caseID), sql.Named("action", input.Action), reason, sql.Named("note", nullablePostString(input.Note)), hours); err != nil {
			return item, err
		}
		users, _, err := readModerationUsers(ctx, tx, sql.NullInt64{Int64: input.ID, Valid: true}, moderationUserFilters{Sort: "newest"}, SessionPage{Start: 1, End: 1}, storage)
		if err != nil || len(users) != 1 {
			return item, errSessionStore
		}
		return users[0], nil
	})
	if err == nil {
		// 提交成功后刷新审核侧未读状态；封禁/解封还需通知目标用户的未读/状态推送通道。
		s.unreadModerationCommitted(ctx)
		if input.Action == "ban" || input.Action == "unban" {
			unreadCommitted(ctx, input.ID)
		}
	}
	return result, err
}

// handleModerationUserActions 处理 POST /api/v2/moderation/users/{user_id}/actions：
// 校验审核权限、目标 ID 合法性、禁止审核员处罚自己，并将事务结果或冲突错误映射为标准响应。
func handleModerationUserActions(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	const base = "/api/v2/moderation/users/"
	path := r.URL.EscapedPath()
	if r.Method != http.MethodPost || !strings.HasPrefix(path, base) {
		return false
	}
	raw, single := strings.CutSuffix(strings.TrimPrefix(path, base), "/actions")
	if !single || raw == "" || strings.Contains(raw, "/") {
		return false
	}
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	serverError := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	store, ok := repo.(moderationUserActionStore)
	if !ok {
		serverError()
		return true
	}
	ctx := r.Context()
	allowed, err := store.ModerationAllowed(ctx, viewer, conversationPolicy(config.ModerationAllowAll, config.ModerationAdminAccounts))
	if err != nil {
		serverError()
		return true
	}
	if !allowed {
		respond(w, 403, 40301, "需要审核权限", nil)
		return true
	}
	raw, _ = url.PathUnescape(raw)
	id := moderationTargetID(raw)
	if id == 0 {
		respond(w, 400, 40001, "user_id 参数错误", nil)
		return true
	}
	if id == viewer {
		respond(w, 403, 40301, "不能处罚自己", nil)
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return true
	}
	input, invalid := parseUserAction(body, id)
	if invalid != "" {
		respond(w, 400, 40001, invalid, nil)
		return true
	}
	result, err := store.ModerateUser(ctx, viewer, input, config.Storage)
	switch {
	case errors.Is(err, errModerationUserMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case errors.Is(err, errModerationUserState):
		respond(w, 409, 40901, "账号状态不允许此处置", nil)
	case err != nil:
		serverError()
	default:
		respond(w, 200, 200, "user moderation action applied", result)
	}
	return true
}
