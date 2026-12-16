// recommendation_feedback.go 实现推荐反馈（不感兴趣/减少推荐等）的 HTTP 入口与 Oracle 持久化。
// 启动时加载嵌入式契约 SQL，运行时负责兼容新旧请求体格式、校验目标与账号状态并在事务中原子写入反馈记录。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"slices"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// recommendationFeedbackSQL 在包初始化阶段解析推荐反馈所需的契约 SQL 与允许的动作/资源目标白名单。
var recommendationFeedbackSQL = func() struct {
	Actions                                        []string
	Targets                                        map[string]string
	Schema, LockActor, Save, FeedFilter, FeedOrder string
} {
	var spec struct {
		Actions                                        []string
		Targets                                        map[string]string
		Schema, LockActor, Save, FeedFilter, FeedOrder string
	}
	if err := json.Unmarshal(contracts.RecommendationFeedbackSQL, &spec); err != nil {
		panic("invalid recommendation feedback SQL")
	}
	return spec
}()

// 领域错误：分别表示反馈表未部署就绪（映射 503）以及操作者账号不可用（映射 403）。
var (
	errFeedbackSchema = errors.New("recommendation feedback schema unavailable")
	errFeedbackActor  = errors.New("recommendation feedback account unavailable")
)

// recommendationFeedback 表示经参数校验与归一化后的单条推荐反馈输入。
type recommendationFeedback struct {
	resourceType   string
	resourceID     int64
	action, reason string
}

// parseRecommendationFeedback 解析并校验推荐反馈请求体。
// 同时兼容新版通用格式（resource_type/resource_id/action）与旧版帖子快捷格式（post_id/feedback），
// 严格拒绝多余字段、非安全整数 ID、非法动作及超长或含 NUL 字节的 reason。
func parseRecommendationFeedback(body map[string]any) (recommendationFeedback, bool) {
	_, hasPostID := body["post_id"]
	_, hasFeedback := body["feedback"]
	fields := []string{"resource_type", "resource_id", "action", "reason"}
	kind, _ := body["resource_type"].(string)
	id, _ := body["resource_id"].(float64)
	action, _ := body["action"].(string)
	// 若请求携带旧版字段，则切换到帖子反馈字段白名单并固定资源类型为 post。
	if hasPostID || hasFeedback {
		fields = []string{"post_id", "feedback", "reason"}
		kind = "post"
		id, _ = body["post_id"].(float64)
		action, _ = body["feedback"].(string)
	}
	// 严格字段白名单检查，防止混用新旧字段或传入未知参数。
	for key := range body {
		if !slices.Contains(fields, key) {
			return recommendationFeedback{}, false
		}
	}
	// 校验目标类型在契约中受支持、资源 ID 为 JS 安全正整数且动作在白名单内。
	if recommendationFeedbackSQL.Targets[kind] == "" || id < 1 || id > 9007199254740991 || math.Trunc(id) != id ||
		!slices.Contains(recommendationFeedbackSQL.Actions, action) {
		return recommendationFeedback{}, false
	}
	reason := ""
	if raw, provided := body["reason"]; provided {
		var ok bool
		if reason, ok = raw.(string); !ok {
			return recommendationFeedback{}, false
		}
		reason = strings.TrimFunc(reason, jsTrimSpace)
		if len(reason) > 500 || strings.ContainsRune(reason, 0) {
			return recommendationFeedback{}, false
		}
	}
	return recommendationFeedback{kind, int64(id), action, reason}, true
}

// feedbackSchemaReady 检测推荐反馈依赖的数据表是否已在当前 Oracle Schema 中就绪。
func feedbackSchemaReady(ctx context.Context, db publicProfileQueryer) (bool, error) {
	var table string
	err := db.QueryRowContext(ctx, recommendationFeedbackSQL.Schema).Scan(&table)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// recommendationFeedbackStore 抽象推荐反馈的持久化写入能力。
type recommendationFeedbackStore interface {
	WriteRecommendationFeedback(context.Context, int64, recommendationFeedback) error
}

// WriteRecommendationFeedback 在单个事务内校验表结构、锁定有效操作者、核实目标存在性并保存反馈记录。
func (s OracleSessions) WriteRecommendationFeedback(ctx context.Context, actor int64, input recommendationFeedback) error {
	_, err := statementTransaction(ctx, s.DB, func(tx *sql.Tx) (struct{}, error) {
		var result struct{}
		// 先确认表结构已部署，避免在未迁移环境抛出底层 SQL 错误。
		ready, err := feedbackSchemaReady(ctx, tx)
		if err != nil {
			return result, err
		}
		if !ready {
			return result, errFeedbackSchema
		}
		actorBind, resourceBind := sql.Named("actor_id", actor), sql.Named("resource_id", input.resourceID)
		var found int64
		// 锁定并校验操作者账号仍处于可用状态，避免禁用账号并发写入。
		if err := tx.QueryRowContext(ctx, recommendationFeedbackSQL.LockActor, actorBind).Scan(&found); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return result, errFeedbackActor
			}
			return result, err
		}
		// 校验目标资源存在；非 tag 资源（如帖子/作者）还需传入 actor_id 过滤不可见或拉黑目标。
		targetBinds := []any{resourceBind}
		if input.resourceType != "tag" {
			targetBinds = append(targetBinds, actorBind)
		}
		if err := tx.QueryRowContext(ctx, recommendationFeedbackSQL.Targets[input.resourceType], targetBinds...).Scan(&found); err != nil {
			return result, err
		}
		rows, err := tx.ExecContext(ctx, recommendationFeedbackSQL.Save, actorBind, resourceBind,
			sql.Named("resource_type", input.resourceType), sql.Named("action", input.action), sql.Named("reason", nullablePostString(input.reason)))
		if err != nil {
			return result, err
		}
		// 严格要求单行生效，防止异常触发器或条件不匹配导致静默漏写。
		if affected, err := rows.RowsAffected(); err != nil || affected != 1 {
			return result, errSessionStore
		}
		return result, nil
	})
	return err
}

// writeRecommendationFeedback 处理提交推荐反馈的 HTTP 请求，完成鉴权、入参校验与领域错误映射。
func writeRecommendationFeedback(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) {
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	input, ok := parseRecommendationFeedback(body)
	if !ok {
		respond(w, 400, 40001, "推荐反馈参数错误", nil)
		return
	}
	store, ok := repo.(recommendationFeedbackStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	switch err := store.WriteRecommendationFeedback(r.Context(), viewer, input); {
	case err == nil:
		respond(w, 200, 200, "success", map[string]bool{"accepted": true})
	case errors.Is(err, errFeedbackSchema):
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
	case errors.Is(err, errFeedbackActor):
		respond(w, 403, 40301, "账号不可用", nil)
	case errors.Is(err, sql.ErrNoRows):
		respond(w, 404, 40401, "反馈目标不存在", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
}
