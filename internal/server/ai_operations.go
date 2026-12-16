// ai_operations.go 提供审核后台 AI 运维总览接口（GET /api/v2/moderation/ai/operations）。
// 聚合模型路由及节点存活状态、知识库索引同步进度、服务级限流配额、审核建议人工反馈统计与技能注册表。
// 核心流程：鉴权与审核权限校验 -> 读取数据库反馈及技能快照 -> 并发探测外部模型节点/索引服务/Redis 配额 -> 返回非缓存聚合视图。
package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// aiOpsContract 在启动期加载运维监控契约，声明待巡检的角色列表、外部探测超时与反馈聚合 SQL。
var aiOpsContract = func() struct {
	Roles                                               []string
	HealthTimeoutMilliseconds, IndexTimeoutMilliseconds int
	IndexStatusPath, FeedbackSQL                        string
} {
	var spec struct {
		Roles                                               []string
		HealthTimeoutMilliseconds, IndexTimeoutMilliseconds int
		IndexStatusPath, FeedbackSQL                        string
	}
	if json.Unmarshal(contracts.AIOperationsContract, &spec) != nil {
		panic("invalid AI operations contract")
	}
	return spec
}()

// aiOpsFeedback 表示按模型与配置修订版本分组的审核建议人工反馈统计及有效准确率。
type aiOpsFeedback struct {
	ModelID        *string  `json:"model_id"`
	ModelVersion   *string  `json:"model_version"`
	ConfigRevision *int64   `json:"config_revision"`
	Helpful        int64    `json:"helpful"`
	Incorrect      int64    `json:"incorrect"`
	Insufficient   int64    `json:"insufficient"`
	Accuracy       *float64 `json:"accuracy"`
}

// aiOpsSkill 描述运维视图中的单个技能定义与当前启用状态。
type aiOpsSkill struct {
	ID      string `json:"id"`
	Purpose string `json:"purpose"`
	Version int    `json:"version"`
	Enabled bool   `json:"enabled"`
}

// aiOpsSkills 表示包含代数版本号的技能注册表快照。
type aiOpsSkills struct {
	Generation int64        `json:"generation"`
	Items      []aiOpsSkill `json:"items"`
}

// aiOpsStore 定义运维接口依赖的审核权限检查和数据库只读聚合查询能力。
type aiOpsStore interface {
	ModerationAllowed(context.Context, int64, moderationPolicy) (bool, error)
	ReadAIOps(context.Context, int64) ([]aiOpsFeedback, *aiOpsSkills, error)
}

// ReadAIOps 从 Oracle 查询审核建议反馈统计并计算准确率，同时尝试加载技能注册表；
// 若技能注册表暂不可用则降级返回 skills=nil，避免阻断反馈统计展示。
func (s OracleSessions) ReadAIOps(ctx context.Context, actor int64) ([]aiOpsFeedback, *aiOpsSkills, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer conn.Close()
	rows, err := conn.QueryContext(ctx, aiOpsContract.FeedbackSQL)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	feedback := []aiOpsFeedback{}
	for rows.Next() {
		var row aiOpsFeedback
		if err := rows.Scan(&row.ModelID, &row.ModelVersion, &row.ConfigRevision,
			&row.Helpful, &row.Incorrect, &row.Insufficient); err != nil {
			return nil, nil, err
		}
		// 仅在存在明确对错评价（helpful + incorrect > 0）时计算准确率，排除 insufficient 样本。
		if answered := row.Helpful + row.Incorrect; answered > 0 {
			accuracy := float64(row.Helpful) / float64(answered)
			row.Accuracy = &accuracy
		}
		feedback = append(feedback, row)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	config, err := loadSkillRegistry(ctx, conn, actor)
	if err != nil {
		return feedback, nil, nil
	}
	skills := &aiOpsSkills{Generation: config.Generation, Items: []aiOpsSkill{}}
	for _, item := range skillDefinitions {
		skills.Items = append(skills.Items, aiOpsSkill{item.id, item.purpose, item.version, config.Registry.enabled[item.id]})
	}
	return feedback, skills, nil
}

// aiOpsModel 表示单个业务用途对应模型配置的路由信息与实时探活状态。
type aiOpsModel struct {
	Purpose string  `json:"purpose"`
	Node    *string `json:"provider_id"`
	Model   *string `json:"model_id"`
	Version *string `json:"model_version"`
	State   string  `json:"state"`
}

// aiOpsIndex 描述外部知识库索引服务的当前文档点数、同步阶段及调度时间戳。
type aiOpsIndex struct {
	Points      int64   `json:"point_count"`
	Phase       *string `json:"phase"`
	LastSuccess *int64  `json:"last_success_at"`
	Next        *int64  `json:"next_at"`
}

// readOpsJSON 以独立超时和 1 MiB 响应体上限发起运维 GET 探测并将 JSON 解码到 into。
func readOpsJSON(ctx context.Context, address, key string, timeoutMillis int, into any) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMillis)*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return false
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	res, err := knowledgeIndexHTTP.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(res.Body, 1048576)).Decode(into) == nil
}

// readOpsIndex 探测知识库索引服务的就绪状态；配置不合法、未就绪或协议版本不符时返回 nil。
func readOpsIndex(ctx context.Context) *aiOpsIndex {
	address := strings.TrimRight(os.Getenv("AI_KNOWLEDGE_INDEX_URL"), "/")
	key := os.Getenv("AI_INDEX_SERVICE_TOKEN")
	if !ai.ValidHTTPBaseURL(address) || len(key) < 32 {
		return nil
	}
	var result struct {
		Version int
		Ready   bool
		Status  *aiOpsIndex
	}
	if !readOpsJSON(ctx, address+aiOpsContract.IndexStatusPath, key, aiOpsContract.IndexTimeoutMilliseconds, &result) ||
		result.Version != 1 || !result.Ready {
		return nil
	}
	// 仅保留契约认可的运行阶段值，屏蔽未知或异常状态文本。
	if result.Status != nil && result.Status.Phase != nil {
		switch *result.Status.Phase {
		case "syncing", "pruning", "waiting", "stopped":
		default:
			result.Status.Phase = nil
		}
	}
	return result.Status
}

// readOpsModels 遍历契约定义的所有业务角色，解析当前路由配置并并发探测各模型节点状态，
// 同时收集去重后的服务节点列表与配置修订号。
func readOpsModels(ctx context.Context, config RefreshConfig) ([]aiOpsModel, []string, *int64) {
	results := make([]aiOpsModel, len(aiOpsContract.Roles))
	nodes := []string{}
	seen := map[string]bool{}
	router, _ := config.modelRouter()
	var revision *int64
	var wait sync.WaitGroup
	for i, purpose := range aiOpsContract.Roles {
		results[i] = aiOpsModel{Purpose: purpose, State: "unconfigured"}
		if router == nil {
			continue
		}
		// 群组助手（group）复用路由表中的 agent 角色配置。
		role := purpose
		if purpose == "group" {
			role = "agent"
		}
		selected, err := router.Select(role, nil)
		if err != nil {
			continue
		}
		revision = &selected.ConfigurationRevision
		if !seen[selected.ProviderID] {
			seen[selected.ProviderID] = true
			nodes = append(nodes, selected.ProviderID)
		}
		results[i].Node, results[i].Model = &selected.ProviderID, &selected.ProfileID
		if selected.ModelVersion != "" {
			results[i].Version = &selected.ModelVersion
		}
		// 并发探测各角色上游端点，避免单节点慢响应串行拖长运维接口延迟。
		wait.Go(func() {
			results[i].State = probeOpsModel(ctx, selected, config)
		})
	}
	wait.Wait()
	return results, nodes, revision
}

// probeOpsModel 对单个选定模型执行凭据检查与模型列表探活，
// 返回 missing_credential / unreachable / model_unavailable / ready 四种状态之一。
func probeOpsModel(ctx context.Context, model ai.Selection, config RefreshConfig) string {
	key := ""
	if model.APIKeyEnv != nil {
		if config.aiCredential == nil {
			return "missing_credential"
		}
		var err error
		key, err = config.aiCredential(*model.APIKeyEnv)
		if err != nil || key == "" {
			return "missing_credential"
		}
	}
	var result struct {
		Data   []struct{ ID string }
		Models []struct{ Name string }
	}
	// 兼容 OpenAI 兼容接口（/models）与 Ollama 原生标签接口（/api/tags）。
	endpoint := "/models"
	if model.Adapter == "ollama" {
		endpoint = "/api/tags"
	}
	if !readOpsJSON(ctx, strings.TrimRight(model.BaseURL, "/")+endpoint, key, aiOpsContract.HealthTimeoutMilliseconds, &result) {
		return "unreachable"
	}
	for _, row := range result.Data {
		if row.ID == model.Model {
			return "ready"
		}
	}
	for _, row := range result.Models {
		if row.Name == model.Model {
			return "ready"
		}
	}
	return "model_unavailable"
}

// handleAIOperations 处理 GET /api/v2/moderation/ai/operations 请求，
// 在校验审核员身份后聚合数据库统计与并发拉取的外部运行时状态。
func handleAIOperations(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	if r.Method != http.MethodGet || r.URL.EscapedPath() != "/api/v2/moderation/ai/operations" {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	actor, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	store, ok := repo.(aiOpsStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	ctx := r.Context()
	allowed, err := store.ModerationAllowed(ctx, actor, conversationPolicy(config.ModerationAllowAll, config.ModerationAdminAccounts))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if !allowed {
		respond(w, 403, 40301, "需要审核权限", nil)
		return true
	}
	feedback, skills, err := store.ReadAIOps(ctx, actor)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	var models []aiOpsModel
	var nodes []string
	var revision *int64
	var index *aiOpsIndex
	quota := accountQuota{Window: aiQuotaContract.WindowMilliseconds / 1000}
	// 并发拉取模型探活、索引状态与服务级配额计数，降低整体等待时间。
	var wait sync.WaitGroup
	wait.Go(func() { models, nodes, revision = readOpsModels(ctx, config) })
	wait.Go(func() { index = readOpsIndex(ctx) })
	wait.Go(func() {
		limit := aiQuotaLimit(os.LookupEnv, "AI_QUOTA_SERVICE_PER_MINUTE", aiQuotaContract.ServiceLimit)
		if limiter, ok := config.AIModelQuotaLimiter.(*RedisAIModelQuota); ok {
			limit = limiter.totalLimit
			quota.Used = limiter.readQuotaUnits(ctx, "service")
		}
		if limit > 0 {
			quota.Limit = &limit
		}
	})
	wait.Wait()
	respond(w, 200, 200, "success", map[string]any{
		"backend": "go", "model_config_revision": revision, "models": models, "nodes": nodes,
		"global_quota": quota, "index": index, "feedback": feedback, "skills": skills,
	})
	return true
}
