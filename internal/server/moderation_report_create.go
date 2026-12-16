// 本文件实现用户提交举报接口（POST /api/v2/reports）的入参校验、目标可见性检查、幂等去重与案件聚合入库。
// 上下游交互：由 moderation_reports.go 的 handleModerationReports 路由分发进入 handleCreateReport，
// 复用 moderationReportsContract 契约、scanReport 与 reportRow.hydrate，提交后通过 unreadModerationCommitted 通知审核端。
// 关键不变量：禁止自举报；同一用户对同一目标已存在待处理举报时，仅当全部提交字段一致才幂等复用，否则返回 409 冲突。
package server

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

var (
	// errOpenReport 表示当前举报人对同一目标已存在内容不同的未结举报，用于映射 HTTP 409。
	errOpenReport      = errors.New("open report already exists")
	// reportEvidenceLink 编译自契约中的举证链接正则，用于限制 evidence_url 格式合法性。
	reportEvidenceLink = regexp.MustCompile(moderationReportsContract.Create.EvidencePattern)
)

// reportInput 保存通过格式与枚举校验后的创建举报入参。
type reportInput struct {
	TargetID                                               int64
	TargetType, Reason, Priority, Description, EvidenceURL string
}

// reportCreator 定义举报创建的持久化存储接口。
type reportCreator interface {
	CreateReport(context.Context, int64, reportInput, StorageURLPolicy) (moderationReport, error)
}

// parseReportInput 按 moderationReportsContract 逐项校验举报请求体：
// 校验 target_type、target_id（JS 安全整数范围内）、reason、可选 priority（默认 "normal"）、
// 以及不超过长度上限且不含 NUL 的 description/evidence_url；失败时返回首个非法字段名。
func parseReportInput(body map[string]any) (reportInput, string) {
	spec := moderationReportsContract
	field := func(key string) string {
		value, _ := body[key].(string)
		return strings.TrimFunc(value, jsTrimSpace)
	}
	var input reportInput
	input.TargetType = field("target_type")
	if !slices.Contains(spec.TargetTypes, input.TargetType) {
		return input, "target_type"
	}
	switch value := body["target_id"].(type) {
	case float64:
		if value >= 1 && value <= 9007199254740991 && math.Trunc(value) == value {
			input.TargetID = int64(value)
		}
	case string:
		if publicID.MatchString(value) {
			input.TargetID, _ = strconv.ParseInt(value, 10, 64)
		}
	}
	if input.TargetID <= 0 || input.TargetID > 9007199254740991 {
		return input, "target_id"
	}
	input.Reason = field("reason")
	if !slices.Contains(spec.Reasons, input.Reason) {
		return input, "reason"
	}
	input.Priority = "normal"
	if _, provided := body["priority"]; provided {
		input.Priority = field("priority")
		if !slices.Contains(spec.Create.Priorities, input.Priority) {
			return input, "priority"
		}
	}
	for _, text := range []struct {
		key  string
		dest *string
	}{
		{"description", &input.Description}, {"evidence_url", &input.EvidenceURL},
	} {
		if body[text.key] == nil {
			continue
		}
		value, ok := body[text.key].(string)
		value = strings.TrimFunc(value, jsTrimSpace)
		if !ok || len(value) > spec.Create.MaxTextBytes || strings.ContainsRune(value, 0) {
			return input, text.key
		}
		*text.dest = value
	}
	if input.EvidenceURL != "" && !reportEvidenceLink.MatchString(input.EvidenceURL) {
		return input, "evidence_url"
	}
	return input, ""
}

// CreateReport 在单事务内验证目标可见性、处理未结举报的幂等/冲突分支并同步合并审核案件统计。
// 事务提交成功后广播审核未读变更事件，并返回已补全举报人与处理人资料的完整 moderationReport。
func (s OracleSessions) CreateReport(ctx context.Context, viewer int64, input reportInput, storage StorageURLPolicy) (moderationReport, error) {
	result, err := statementTransaction(ctx, s.DB, func(tx *sql.Tx) (moderationReport, error) {
		spec := moderationReportsContract
		kind, target, actor := sql.Named("target_type", input.TargetType), sql.Named("target_id", input.TargetID), sql.Named("viewer_id", viewer)
		var visible int64
		// 依据 target_type 执行对应的可见性检查 SQL；目标不存在或对当前用户不可见时返回 sql.ErrNoRows（映射 404）。
		if err := tx.QueryRowContext(ctx, spec.Create.Targets[input.TargetType], target, actor).Scan(&visible); err != nil {
			return moderationReport{}, err
		}
		var id int64
		var reason, description, evidence, priority sql.NullString
		// 检查同一举报人对该目标是否已有未关闭举报，用于实现重试幂等并阻止重复刷单。
		err := tx.QueryRowContext(ctx, spec.SQL["findOpen"], kind, target, actor).Scan(&id, &reason, &description, &evidence, &priority)
		switch {
		case err == nil:
			// 已有未结举报时，仅当所有业务字段完全一致才视为安全重试并回读原记录，否则报冲突。
			if reason.String != input.Reason || description.String != input.Description || evidence.String != input.EvidenceURL || priority.String != input.Priority {
				return moderationReport{}, errOpenReport
			}
		case errors.Is(err, sql.ErrNoRows):
			// 不存在未结举报：分配新举报 ID、写入举报记录，并同步 upsert/汇总对应目标的审核案件计数。
			if err := tx.QueryRowContext(ctx, spec.SQL["next"]).Scan(&id); err != nil || id <= 0 {
				return moderationReport{}, errSessionStore
			}
			insert, err := tx.ExecContext(ctx, spec.SQL["insert"], sql.Named("report_id", id), kind, target, actor,
				sql.Named("reason", input.Reason), sql.Named("description", nullablePostString(input.Description)),
				sql.Named("evidence_url", nullablePostString(input.EvidenceURL)), sql.Named("priority", input.Priority))
			if err != nil {
				return moderationReport{}, errSessionStore
			}
			if n, err := insert.RowsAffected(); err != nil || n != 1 {
				return moderationReport{}, errSessionStore
			}
			stats, err := tx.ExecContext(ctx, spec.SQL["mergeCase"], kind, target)
			if err != nil {
				return moderationReport{}, errSessionStore
			}
			if n, err := stats.RowsAffected(); err != nil || n != 1 {
				return moderationReport{}, errSessionStore
			}
		default:
			return moderationReport{}, errSessionStore
		}
		var total int64
		row, err := scanReport(tx.QueryRowContext(ctx, spec.SQL["read"], sql.Named("report_id", id)), &total)
		if err != nil || row.ID != id {
			return moderationReport{}, errSessionStore
		}
		return row.hydrate(ctx, tx, viewer, storage)
	})
	if err == nil {
		// 举报落库提交后再推送审核未读更新，确保审核台统计不会早于事务可见。
		s.unreadModerationCommitted(ctx)
	}
	return result, err
}

// handleCreateReport 处理 POST /api/v2/reports：验证登录态与入参、拦截自举报并将存储错误映射为 HTTP 404/409/500。
func handleCreateReport(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, storage StorageURLPolicy) {
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	input, invalid := parseReportInput(body)
	if invalid != "" {
		respond(w, 400, 40001, invalid+" 参数错误", nil)
		return
	}
	if input.TargetType == "user" && input.TargetID == viewer {
		respond(w, 403, 40301, "不能举报自己", nil)
		return
	}
	store, ok := repo.(reportCreator)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	result, err := store.CreateReport(r.Context(), viewer, input, storage)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		respond(w, 404, 40401, "举报目标不存在", nil)
	case errors.Is(err, errOpenReport):
		respond(w, 409, 40901, "已有待处理举报", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, "report created", result)
	}
}
