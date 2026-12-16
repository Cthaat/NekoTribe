// 本文件实现 AI 功能可用性查询接口（GET /api/v2/ai/availability）。
// 核心职责：结合数据库中的技能注册表开关、运行期模型路由配置与环境变量凭据有效性，以及用户个人写作提供方（BYOK）状态，
// 向前端返回四大 AI 场景（knowledge/writing/group/moderation）的开关状态、可推理状态及可选技能清单。
package server

import (
	"context"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// aiAvailability 描述四大 AI 业务场景的启用或就绪布尔位。
type aiAvailability struct {
	Knowledge  bool `json:"knowledge"`
	Writing    bool `json:"writing"`
	Group      bool `json:"group"`
	Moderation bool `json:"moderation"`
}

// aiAvailabilityResponse 为 /api/v2/ai/availability 的响应载荷：
// 顶层布尔位反映技能注册表开关，Inference 反映底层模型与凭据综合就绪度，Skills 列出前端显式选择所需技能元数据。
type aiAvailabilityResponse struct {
	aiAvailability
	Inference           aiAvailability     `json:"inference"`
	ModelConfigRevision *int64             `json:"model_config_revision"`
	Skills              []aiAvailableSkill `json:"skills"`
}

// aiAvailableSkill 描述单个内置 AI 技能的标识、用途、版本号与当前启用状态。
type aiAvailableSkill struct {
	ID                string `json:"id"`
	Purpose           string `json:"purpose"`
	Version           int    `json:"version"`
	Enabled           bool   `json:"enabled"`
	ExplicitSelection bool   `json:"explicit_selection,omitempty"`
}

// availableSkillMetadata 将技能注册表布尔开关映射为前端展示与显式选择所需的技能元数据切片。
func availableSkillMetadata(flags aiAvailability) []aiAvailableSkill {
	enabled := map[string]bool{
		"knowledge": flags.Knowledge, "writing": flags.Writing,
		"group": flags.Group, "moderation": flags.Moderation,
	}
	skills := make([]aiAvailableSkill, 0, len(skillDefinitions))
	for _, item := range skillDefinitions {
		skills = append(skills, aiAvailableSkill{
			ID: item.id, Purpose: item.purpose, Version: item.version, Enabled: enabled[item.purpose],
			ExplicitSelection: true,
		})
	}
	return skills
}

// inferenceAvailability 在技能开关基础上叠加模型路由与凭据校验，计算各场景实际可执行推理的可用性与配置版本号。
// 若模型路由未就绪或配置版本号越界，返回全 false 与 nil 版本号。
func inferenceAvailability(config RefreshConfig, skills aiAvailability) (aiAvailability, *int64) {
	router, err := config.modelRouter()
	if err != nil {
		return aiAvailability{}, nil
	}
	selection, err := router.Select("knowledge", nil)
	if err != nil || selection.ConfigurationRevision > 999999999999999 {
		return aiAvailability{}, nil
	}
	// configured 校验指定路由器角色已绑定模型，且其引用的 APIKeyEnv 凭证存在并仅包含合法可见 ASCII 字符。
	configured := func(role string) bool {
		model, err := router.Select(role, nil)
		if err != nil {
			return false
		}
		if model.APIKeyEnv == nil {
			return true
		}
		if config.aiCredential == nil {
			return false
		}
		key, err := config.aiCredential(*model.APIKeyEnv)
		if err != nil || len(key) == 0 {
			return false
		}
		for i := 0; i < len(key); i++ {
			if key[i] < 0x21 || key[i] > 0x7e {
				return false
			}
		}
		return true
	}
	// 注意：业务层 group 场景复用路由器中的 agent 角色配置。
	return aiAvailability{
		Knowledge: skills.Knowledge && configured("knowledge"), Writing: skills.Writing && configured("writing"),
		Group: skills.Group && configured("agent"), Moderation: skills.Moderation && configured("moderation"),
	}, &selection.ConfigurationRevision
}

// aiAvailabilityStore 抽象从持久层读取当前用户视角下 AI 技能启用状态的接口。
type aiAvailabilityStore interface {
	readAIAvailability(context.Context, int64) (aiAvailability, error)
}

// readAIAvailability 使用独立数据库连接加载技能注册表配置，计算四大业务场景的启用状态。
func (s OracleSessions) readAIAvailability(ctx context.Context, actor int64) (result aiAvailability, err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return result, errSkillConfigUnavailable
	}
	defer func() {
		if conn.Close() != nil {
			result = aiAvailability{}
			err = errSkillConfigUnavailable
		}
	}()
	config, e := loadSkillRegistry(ctx, conn, actor)
	if e != nil {
		return result, errSkillConfigUnavailable
	}
	enabled := func(purpose string) bool {
		item, _ := skillForPurpose(purpose)
		return config.Registry.enabled[item.id]
	}
	return aiAvailability{
		Knowledge: enabled("knowledge"), Writing: enabled("writing"),
		Group: enabled("group"), Moderation: enabled("moderation"),
	}, nil
}

// aiAvailabilityRoute 处理 GET /api/v2/ai/availability 路由，返回是否命中该路径。
func aiAvailabilityRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if r.URL.EscapedPath() != "/api/v2/ai/availability" {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	if r.Method != http.MethodGet {
		respond(w, 404, 40404, "API route not found", nil)
		return true
	}
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	store, ok := repository.(aiAvailabilityStore)
	if !ok {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return true
	}
	result, err := store.readAIAvailability(r.Context(), actor)
	if err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return true
	}
	inference, revision := inferenceAvailability(config, result)
	// 当写作技能启用且系统开启了用户个人提供方（BYOK）时，按用户已激活的个人模型覆写写作推理可用性；
	// 查询个人配置异常时保守将 Writing 置为 false。
	if result.Writing && config.userProvider.key != nil {
		personal, _, err := activeUserWritingProvider(r.Context(), repository, actor, config.userProvider)
		if err != nil {
			inference.Writing = false
		} else if personal != nil {
			inference.Writing = true
		}
	}
	respond(w, 200, 200, "success", aiAvailabilityResponse{
		aiAvailability: result, Inference: inference, ModelConfigRevision: revision, Skills: availableSkillMetadata(result),
	})
	return true
}
