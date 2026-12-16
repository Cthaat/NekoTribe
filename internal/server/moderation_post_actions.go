// 本文件实现帖子内容审核的单项处置（POST /api/v2/moderation/content/{post_id}/actions）
// 与批量处置（POST /api/v2/moderation/content/bulk-actions）接口。
// 上下游交互：加载 contracts.ModerationPostActionsContract 契约；事务内同步更新帖子删除态、审核案件状态、
// 关联举报状态并写入审计日志，提交后触发 unreadModerationCommitted 刷新审核未读计数，单项处置回读最新 contentQueueItem。
// 关键不变量：目标帖子 ID 排序去重后按序加锁防死锁；动态读取审核开关（认领开关、拒绝必填备注）并校验案件认领归属。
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

// postActionSpec 定义单个审核动作对应的目标案件状态、关联举报流转状态及可选帖子软删除标记。
type postActionSpec struct {
	Status, Report string
	Deleted        *int64
}

// postActionsContract 对应帖子审核动作契约，约束批量上限、备注/原因字节上限、合法动作表与 SQL 模板。
type postActionsContract struct {
	MaxPosts, MaxReasonBytes, MaxNoteBytes int
	Actions                                map[string]postActionSpec
	SQL                                    map[string]string
}

// moderationPostActions 在初始化阶段加载并校验帖子审核动作契约。
var moderationPostActions = func() postActionsContract {
	var spec postActionsContract
	if err := json.Unmarshal(contracts.ModerationPostActionsContract, &spec); err != nil {
		panic("invalid moderation post actions contract")
	}
	return spec
}()

// 帖子审核业务的哨兵错误，由 HTTP 处理器分别映射为 404/400/403/409 响应。
var errPostActionMissing = errors.New("moderation post missing")
var errPostActionNote = errors.New("moderation note required")
var errPostActionClaimDisabled = errors.New("moderation claiming disabled")
var errPostActionClaimed = errors.New("moderation case assigned to another reviewer")

// postActionInput 封装已校验的帖子审核请求参数，IDs 保证已去重且升序排列。
type postActionInput struct {
	IDs                  []int64
	Action, Reason, Note string
	Bulk                 bool
}

// postActionResult 表示帖子审核执行结果：单项处置填充 Item，批量处置返回处理数量 Count。
type postActionResult struct {
	Item  contentQueueItem
	Count int
}

// moderationPostActionStore 定义帖子审核动作所需的权限校验与事务处置存储接口。
type moderationPostActionStore interface {
	ModerationAllowed(context.Context, int64, moderationPolicy) (bool, error)
	ModeratePosts(context.Context, int64, postActionInput, StorageURLPolicy) (postActionResult, error)
}

// moderationTargetID 将 JSON 数值或路径/字符串 ID 严格解析为正的 JS 安全整数（[1, 2^53-1]），无效返回 0。
func moderationTargetID(input any) int64 {
	switch v := input.(type) {
	case float64:
		if v > 0 && v <= 9007199254740991 && math.Trunc(v) == v {
			return int64(v)
		}
	case string:
		if publicID.MatchString(v) {
			id, err := strconv.ParseInt(v, 10, 64)
			if err == nil && id <= 9007199254740991 {
				return id
			}
		}
	}
	return 0
}

// parsePostAction 解析并校验单项或批量帖子审核请求体；未传 action 时默认 "flag"。
// 批量模式禁止 claim/release 动作，最终对目标 post_id 排序并去重以固定事务加锁顺序。
func parsePostAction(body map[string]any, raw string, bulk bool) (postActionInput, string) {
	input := postActionInput{Bulk: bulk, Action: "flag"}
	spec := moderationPostActions
	if val, has := body["action"]; has {
		action, _ := val.(string)
		input.Action = strings.TrimFunc(action, jsTrimSpace)
	}
	_, valid := spec.Actions[input.Action]
	if !valid || bulk && (input.Action == "claim" || input.Action == "release") {
		return input, "action 参数错误"
	}
	// 统一校验可选文本字段 note 与 reason：必须为不含 NUL 字节且不超字节上限的字符串。
	for _, field := range []struct {
		name string
		max  int
		dest *string
	}{
		{"note", spec.MaxNoteBytes, &input.Note}, {"reason", spec.MaxReasonBytes, &input.Reason},
	} {
		if body[field.name] == nil {
			continue
		}
		val, ok := body[field.name].(string)
		val = strings.TrimFunc(val, jsTrimSpace)
		if !ok || len(val) > field.max || strings.ContainsRune(val, 0) {
			return input, field.name + " 参数错误"
		}
		*field.dest = val
	}
	values := []any{raw}
	if bulk {
		var ok bool
		values, ok = body["post_ids"].([]any)
		if !ok || len(values) == 0 || len(values) > spec.MaxPosts {
			return input, "post_ids 参数错误"
		}
	}
	for _, value := range values {
		id := moderationTargetID(value)
		if id == 0 {
			return input, "post_id 参数错误"
		}
		input.IDs = append(input.IDs, id)
	}
	// 排序并去重，确保多帖并发处置时按一致顺序获取行锁，防止死锁与重复计数。
	slices.Sort(input.IDs)
	input.IDs = slices.Compact(input.IDs)
	return input, ""
}

// postActionSettings 在事务内实时读取审核动态开关并校验当前动作约束：
// 未显式配置时默认开启 allow_moderator_claim 与 require_note_on_reject；值不为 "0"/"false" 即视为开启。
func postActionSettings(ctx context.Context, tx *sql.Tx, input postActionInput) error {
	rows, err := tx.QueryContext(ctx, moderationPostActions.SQL["settings"])
	if err != nil {
		return err
	}
	defer rows.Close()
	enabled := map[string]bool{"allow_moderator_claim": true, "require_note_on_reject": true}
	for rows.Next() {
		var key string
		var val sql.NullString
		if err := rows.Scan(&key, &val); err != nil {
			return err
		}
		value := strings.ToLower(strings.TrimFunc(val.String, jsTrimSpace))
		enabled[key] = value != "0" && value != "false"
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if (input.Action == "claim" || input.Action == "release") && !enabled["allow_moderator_claim"] {
		return errPostActionClaimDisabled
	}
	if (input.Action == "reject" || input.Action == "remove") && input.Note == "" && enabled["require_note_on_reject"] {
		return errPostActionNote
	}
	return nil
}

// execModerationRow 执行审核 DML 并强校验影响行数恰好为 1，用于保护单行状态机与审计写入不变量。
func execModerationRow(ctx context.Context, tx *sql.Tx, query string, args ...any) error {
	result, err := tx.ExecContext(ctx, query, args...)
	if err != nil {
		return err
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return errSessionStore
	}
	return nil
}

// applyPostAction 在已锁定目标帖子的事务内执行单个帖子的完整审核流转：
// 1) 查询或懒创建审核案件；2) 校验 claim/release 的认领归属；
// 3) 按动作契约更新帖子软删除标记、案件状态及关联未结举报状态；4) 写入审核审计记录。
func applyPostAction(ctx context.Context, tx *sql.Tx, viewer, id int64, input postActionInput) error {
	spec := moderationPostActions
	action := spec.Actions[input.Action]
	key, actor := sql.Named("post_id", id), sql.Named("viewer_id", viewer)
	var caseID int64
	var assigned sql.NullInt64
	err := tx.QueryRowContext(ctx, spec.SQL["case"], key).Scan(&caseID, &assigned)
	if errors.Is(err, sql.ErrNoRows) {
		// 尚未建案的帖子按需创建案件行，随后重新读取以确保拿到有效 case_id。
		if err := execModerationRow(ctx, tx, spec.SQL["create"], key); err != nil {
			return err
		}
		err = tx.QueryRowContext(ctx, spec.SQL["case"], key).Scan(&caseID, &assigned)
	}
	if err != nil || caseID <= 0 {
		return errSessionStore
	}
	// 已被他人认领的案件拒绝非本人执行认领或释放操作，防止误抢单/误释放。
	if (input.Action == "claim" || input.Action == "release") && assigned.Valid && assigned.Int64 != viewer {
		return errPostActionClaimed
	}
	if action.Deleted != nil {
		if err := execModerationRow(ctx, tx, spec.SQL["updatePost"], key, sql.Named("deleted", *action.Deleted)); err != nil {
			return err
		}
	}
	cid, act := sql.Named("case_id", caseID), sql.Named("action", input.Action)
	if err := execModerationRow(ctx, tx, spec.SQL["updateCase"], cid, actor, act, sql.Named("status", action.Status)); err != nil {
		return err
	}
	// 关联举报数量可能为 0 或多条，因此此处不要求 RowsAffected == 1。
	if _, err := tx.ExecContext(ctx, spec.SQL["updateReports"], key, actor, sql.Named("status", action.Report)); err != nil {
		return err
	}
	return execModerationRow(ctx, tx, spec.SQL["audit"], cid, key, act, actor, sql.Named("reason", nullablePostString(input.Reason)), sql.Named("note", nullablePostString(input.Note)))
}

// ModeratePosts 在单事务内执行帖子审核处置：先校验动态开关并按序锁定全部目标帖子，
// 随后逐条应用动作；单项模式在同一事务内回读最新队列项，事务提交后广播审核未读更新事件。
func (s OracleSessions) ModeratePosts(ctx context.Context, viewer int64, input postActionInput, storage StorageURLPolicy) (postActionResult, error) {
	result, err := statementTransaction(ctx, s.DB, func(tx *sql.Tx) (postActionResult, error) {
		var out postActionResult
		if err := postActionSettings(ctx, tx, input); err != nil {
			return out, err
		}
		// 先按已排序的 ID 顺序逐一锁行并确认所有目标帖子存在，避免中途缺失导致部分写后回滚。
		for _, id := range input.IDs {
			var locked int64
			err := tx.QueryRowContext(ctx, moderationPostActions.SQL["post"], sql.Named("post_id", id)).Scan(&locked)
			if errors.Is(err, sql.ErrNoRows) {
				return out, errPostActionMissing
			}
			if err != nil {
				return out, err
			}
		}
		for _, id := range input.IDs {
			if err := applyPostAction(ctx, tx, viewer, id, input); err != nil {
				return out, err
			}
		}
		out.Count = len(input.IDs)
		if !input.Bulk {
			// 单项处置在提交前直接回读带完整补全信息的案件项，保证返回视图与刚写入的状态严格一致。
			items, _, err := readModerationContent(ctx, tx, viewer, sql.NullInt64{Int64: input.IDs[0], Valid: true},
				contentQueueFilters{Date: "all", Sort: "newest"}, SessionPage{Start: 1, End: 1}, storage)
			if err != nil || len(items) != 1 {
				return out, errSessionStore
			}
			out.Item = items[0]
		}
		return out, nil
	})
	if err == nil {
		// 仅在数据库事务已提交后通知审核未读事件，避免回滚产生脏通知。
		s.unreadModerationCommitted(ctx)
	}
	return result, err
}

// handleModerationPostActions 路由并处理单项/批量帖子审核接口（POST /api/v2/moderation/content/{id}/actions 与 bulk-actions）。
// 完成路径匹配、登录鉴权、审核权限检查、请求体解析及业务错误到 HTTP 状态码的映射。
func handleModerationPostActions(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	const base = "/api/v2/moderation/content/"
	path := r.URL.EscapedPath()
	if r.Method != http.MethodPost || !strings.HasPrefix(path, base) {
		return false
	}
	suffix := strings.TrimPrefix(path, base)
	bulk := suffix == "bulk-actions"
	raw, single := strings.CutSuffix(suffix, "/actions")
	if !bulk && (!single || raw == "" || strings.Contains(raw, "/")) {
		return false
	}
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	serverError := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	store, ok := repo.(moderationPostActionStore)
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
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return true
	}
	decoded, _ := url.PathUnescape(raw)
	input, invalid := parsePostAction(body, decoded, bulk)
	if invalid != "" {
		respond(w, 400, 40001, invalid, nil)
		return true
	}
	result, err := store.ModeratePosts(ctx, viewer, input, config.Storage)
	switch {
	case errors.Is(err, errPostActionMissing):
		respond(w, 404, 40401, "帖子不存在", nil)
	case errors.Is(err, errPostActionNote):
		respond(w, 400, 40001, "请填写审核备注", nil)
	case errors.Is(err, errPostActionClaimDisabled):
		respond(w, 403, 40301, "审核领取已关闭", nil)
	case errors.Is(err, errPostActionClaimed):
		respond(w, 409, 40901, "案件由其他审核员领取", nil)
	case err != nil:
		serverError()
	case bulk:
		respond(w, 200, 200, "bulk moderation action applied", map[string]int{"processed_count": result.Count})
	default:
		respond(w, 200, 200, "moderation action applied", result.Item)
	}
	return true
}
