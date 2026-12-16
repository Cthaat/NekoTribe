// 本文件实现审核看板统计接口（GET /api/v2/moderation/stats）以及审核系统配置
// 读取与批量更新接口（GET/PATCH /api/v2/moderation/settings）。
// 上下游交互：加载 contracts.ModerationDashboardContract 契约（配置键白名单、数值上限与 SQL 模板）；
// HTTP 入口 handleModerationDashboard 鉴权并校验审核权限后委托 moderationDashboardStore（OracleSessions 实现）读写数据库。
// 关键不变量：配置修改项按 key 排序后在单事务内逐条更新以规避行锁死锁，且每条更新必须恰好命中 1 行。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// moderationDashboardContract 在包初始化时解析审核看板契约，定义合法配置键类型映射、数值上限及 SQL 模板。
var moderationDashboardContract = func() struct {
	Settings  map[string]string
	MaxNumber int64
	SQL       map[string]string
} {
	var spec struct {
		Settings  map[string]string
		MaxNumber int64
		SQL       map[string]string
	}
	if err := json.Unmarshal(contracts.ModerationDashboardContract, &spec); err != nil {
		panic("invalid moderation dashboard contract")
	}
	return spec
}()

// dashboardStats 表示审核看板汇总指标，涵盖待审/通过/拒绝/标记数、当日处理量、平均耗时、未结举报及申诉通过率。
type dashboardStats struct {
	Pending           int64 `json:"pending"`
	Approved          int64 `json:"approved"`
	Rejected          int64 `json:"rejected"`
	Flagged           int64 `json:"flagged"`
	TodayProcessed    int64 `json:"today_processed"`
	AverageMinutes    int64 `json:"avg_process_minutes"`
	OpenReports       int64 `json:"open_reports"`
	AppealSuccessRate int64 `json:"appeal_success_rate"`
}

// dashboardSetting 表示单条持久化审核配置项及其前端展示元数据。
type dashboardSetting struct {
	Key         string `json:"key"`
	Value       string `json:"value"`
	Type        string `json:"value_type"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Updated     string `json:"updated_at"`
}

// dashboardChange 表示通过白名单校验与类型规范化后的单条配置变更。
type dashboardChange struct{ key, value, kind string }

// moderationDashboardStore 定义审核看板所需的权限检查、统计聚合与配置读写存储契约。
type moderationDashboardStore interface {
	ModerationAllowed(context.Context, int64, moderationPolicy) (bool, error)
	ModerationStats(context.Context) (dashboardStats, error)
	ModerationSettings(context.Context) ([]dashboardSetting, error)
	UpdateModerationSettings(context.Context, int64, []dashboardChange) ([]dashboardSetting, error)
}

// dashboardValue 按目标类型（boolean 或非负整数 number）校验并规范化配置项原始值。
// 布尔型统一输出 "true"/"false"；数值型仅接受 [0, MaxNumber] 内的纯数字字符串或无小数位的浮点数并去除前导零。
func dashboardValue(raw any, kind string) (string, bool) {
	if text, ok := raw.(string); ok {
		raw = strings.TrimFunc(text, jsTrimSpace)
	}
	if kind == "boolean" {
		switch raw {
		case true, "true", "1":
			return "true", true
		case false, "false", "0":
			return "false", true
		default:
			return "", false
		}
	}
	maxNumber := moderationDashboardContract.MaxNumber
	switch value := raw.(type) {
	case string:
		// 仅允许纯 ASCII 十进制数字，拒绝正负号、小数点与科学计数法。
		if value == "" || strings.IndexFunc(value, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
			return "", false
		}
		digits := strings.TrimLeft(value, "0")
		if digits == "" {
			return "0", true
		}
		number, err := strconv.ParseInt(digits, 10, 64)
		if err == nil && number <= maxNumber {
			return strconv.FormatInt(number, 10), true
		}
	case float64:
		// JSON 数字默认反序列化为 float64，必须确保非负、未超上限且严格为整数。
		if value >= 0 && value <= float64(maxNumber) && math.Trunc(value) == value {
			return strconv.FormatInt(int64(value), 10), true
		}
	}
	return "", false
}

// dashboardChanges 解析并校验 PATCH 请求中的 settings 数组：
// 要求长度不超过白名单容量、所有 key 均在契约注册表内且不重复、值符合对应类型约束；
// 最终按 key 字典序排序返回，确保事务内按确定顺序加行锁避免死锁。
func dashboardChanges(raw any) ([]dashboardChange, bool) {
	items, ok := raw.([]any)
	registry := moderationDashboardContract.Settings
	if !ok || len(items) > len(registry) {
		return nil, false
	}
	result := make([]dashboardChange, 0, len(items))
	seen := map[string]bool{}
	for _, entry := range items {
		item, ok := entry.(map[string]any)
		if !ok {
			return nil, false
		}
		key, _ := item["key"].(string)
		kind, known := registry[key]
		if !known || seen[key] {
			return nil, false
		}
		value, ok := dashboardValue(item["value"], kind)
		if !ok {
			return nil, false
		}
		seen[key] = true
		result = append(result, dashboardChange{key, value, kind})
	}
	sort.Slice(result, func(i, j int) bool { return result[i].key < result[j].key })
	return result, true
}

// ModerationStats 查询并返回当前审核看板的聚合统计指标。
func (s OracleSessions) ModerationStats(ctx context.Context) (dashboardStats, error) {
	var stats dashboardStats
	err := s.DB.QueryRowContext(ctx, moderationDashboardContract.SQL["stats"]).Scan(
		&stats.Pending, &stats.Approved, &stats.Rejected, &stats.Flagged, &stats.TodayProcessed,
		&stats.AverageMinutes, &stats.OpenReports, &stats.AppealSuccessRate,
	)
	return stats, err
}

// listDashboardSettings 从指定连接或事务中读取全部审核配置，并将未知的 value_type 兜底归一化为 "string"。
func listDashboardSettings(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}) ([]dashboardSetting, error) {
	rows, err := q.QueryContext(ctx, moderationDashboardContract.SQL["list"])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []dashboardSetting{}
	for rows.Next() {
		var key, value, kind, label, description, updated sql.NullString
		if err := rows.Scan(&key, &value, &kind, &label, &description, &updated); err != nil {
			return nil, err
		}
		if kind.String != "number" && kind.String != "boolean" {
			kind.String = "string"
		}
		items = append(items, dashboardSetting{key.String, value.String, kind.String, label.String, description.String, updated.String})
	}
	return items, rows.Err()
}

// ModerationSettings 在只读连接上读取全量审核配置列表。
func (s OracleSessions) ModerationSettings(ctx context.Context) ([]dashboardSetting, error) {
	return listDashboardSettings(ctx, s.DB)
}

// UpdateModerationSettings 在单事务内按序应用配置变更并返回提交前的最新全量配置。
// 空批次直接退化为只读查询；任意条目影响行数不为 1（如配置键缺失）将触发回滚并返回 errSessionStore。
func (s OracleSessions) UpdateModerationSettings(ctx context.Context, actor int64, batch []dashboardChange) ([]dashboardSetting, error) {
	if len(batch) == 0 {
		return s.ModerationSettings(ctx)
	}
	return statementTransaction(ctx, s.DB, func(tx *sql.Tx) ([]dashboardSetting, error) {
		for _, entry := range batch {
			result, err := tx.ExecContext(ctx, moderationDashboardContract.SQL["update"],
				sql.Named("setting_value", entry.value), sql.Named("setting_key", entry.key),
				sql.Named("updated_by", actor), sql.Named("value_type", entry.kind))
			if err != nil {
				return nil, err
			}
			if n, err := result.RowsAffected(); err != nil || n != 1 {
				return nil, errSessionStore
			}
		}
		return listDashboardSettings(ctx, tx)
	})
}

// handleModerationDashboard 路由并处理 /api/v2/moderation/stats（GET）与 /api/v2/moderation/settings（GET/PATCH）。
// 返回 false 表示路径或方法不匹配，交由后续路由继续分发。
func handleModerationDashboard(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	path := r.URL.EscapedPath()
	stats := path == "/api/v2/moderation/stats" && r.Method == http.MethodGet
	settings := path == "/api/v2/moderation/settings" && (r.Method == http.MethodGet || r.Method == http.MethodPatch)
	if !stats && !settings {
		return false
	}
	// 先校验登录态，再依据当前审核策略核验调用方是否具备审核员权限。
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	serverError := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	store, ok := repo.(moderationDashboardStore)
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
	if stats {
		data, err := store.ModerationStats(ctx)
		if err != nil {
			serverError()
			return true
		}
		respond(w, 200, 200, "success", data)
		return true
	}
	// 配置接口按请求方法分流：PATCH 解析校验变更列表并事务写入，GET 直接读取当前配置。
	var data []dashboardSetting
	if r.Method == http.MethodPatch {
		body, ok := readLoginBody(r)
		if !ok {
			respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
			return true
		}
		batch, ok := dashboardChanges(body["settings"])
		if !ok {
			respond(w, 400, 40001, "settings 参数错误", nil)
			return true
		}
		data, err = store.UpdateModerationSettings(ctx, viewer, batch)
	} else {
		data, err = store.ModerationSettings(ctx)
	}
	if err != nil {
		serverError()
		return true
	}
	respond(w, 200, 200, "success", data)
	return true
}
