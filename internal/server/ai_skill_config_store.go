// ai_skill_config_store.go 负责从数据库读取与锁定 AI 技能单例配置表（n_ai_skill_config），
// 校验相关 schema 契约并构建内存技能注册表，同时为知识问答与写作请求在短事务内完成技能选择，
// 保证数据库连接与事务在模型推理开始前彻底释放。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// errSkillConfigUnavailable 表示技能配置表不可用、schema 校验失败、数据损坏或行锁竞争失败。
var errSkillConfigUnavailable = errors.New("SKILL_CONFIG_UNAVAILABLE")

// skillConfig 封装当前生效的技能配置代次、编译后的技能注册表以及已排序的启用技能 ID 列表。
type skillConfig struct {
	Generation int64
	Registry   *skillRegistry
	Enabled    []string
}

// configuredSkillSelection 组合配置代次与本次会话最终选定的技能解析结果。
type configuredSkillSelection struct {
	Generation int64
	Skill      skillSelection
}

// loadSkillRegistry 以无锁方式实时加载当前已激活的技能注册表配置。
// Identity must already be authenticated by the caller. Never cache the row.
func loadSkillRegistry(ctx context.Context, conn knowledgeQueryer, actor int64) (skillConfig, error) {
	return readSkillRegistry(ctx, conn, actor, false)
}

// lockSkillRegistry 在调用方事务内以 FOR UPDATE NOWAIT 加锁读取技能配置行，供管理端写操作串行化更新。
// The caller owns the transaction and must finish it promptly, never spanning inference.
func lockSkillRegistry(ctx context.Context, tx *sql.Tx, actor int64) (skillConfig, error) {
	if tx == nil {
		return skillConfig{}, errSkillConfigUnavailable
	}
	return readSkillRegistry(ctx, tx, actor, true)
}

// readSkillRegistry 校验操作者身份范围并读取非空代次的已激活技能配置。
func readSkillRegistry(ctx context.Context, conn knowledgeQueryer, actor int64, lock bool) (skillConfig, error) {
	if actor < 1 || actor > 9007199254740991 {
		return skillConfig{}, errSkillConfigUnavailable
	}
	config, err := readSkillConfig(ctx, conn, lock)
	if err != nil || config.Generation == 0 {
		return skillConfig{}, errSkillConfigUnavailable
	}
	return config, nil
}

// verifySkillConfigSchema 校验数据库中的 ai-skills 表结构是否符合内嵌 schema 契约。
func verifySkillConfigSchema(ctx context.Context, conn knowledgeQueryer) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.AISkillSchemaCatalog, &catalog) != nil || validateFeatureSchema(ctx, conn, catalog, "ai-skills") != nil {
		return errSkillConfigUnavailable
	}
	return nil
}

// readSkillConfig 校验 schema 后从 n_ai_skill_config 单例表读取技能配置；
// 若表中尚无配置行则返回零值 skillConfig（供引导初始化判定），否则严格校验字段合法性并构建注册表。
func readSkillConfig(ctx context.Context, conn knowledgeQueryer, lock bool) (skillConfig, error) {
	if err := verifySkillConfigSchema(ctx, conn); err != nil {
		return skillConfig{}, err
	}
	query := `SELECT generation,enabled_ids FROM n_ai_skill_config WHERE singleton_id=:singleton_id`
	if lock {
		query += ` FOR UPDATE NOWAIT`
	}
	rows, err := conn.QueryContext(ctx, query, sql.Named("singleton_id", 1))
	if err != nil {
		return skillConfig{}, errSkillConfigUnavailable
	}
	defer rows.Close()
	if !rows.Next() {
		if rows.Err() != nil || rows.Close() != nil {
			return skillConfig{}, errSkillConfigUnavailable
		}
		return skillConfig{}, nil
	}
	var generation int64
	var encoded string
	// 严格校验单行约束、代次上下界、JSON 字符串长度（<= 512 字节）与 UTF-8 有效性。
	if rows.Scan(&generation, &encoded) != nil || rows.Next() || rows.Err() != nil || rows.Close() != nil || generation < 1 || generation > skillWrite.MaxGeneration || len(encoded) > 512 || !utf8.ValidString(encoded) {
		return skillConfig{}, errSkillConfigUnavailable
	}
	var enabled []string
	if json.Unmarshal([]byte(encoded), &enabled) != nil || enabled == nil {
		return skillConfig{}, errSkillConfigUnavailable
	}
	registry, err := newSkillRegistry(enabled)
	if err != nil {
		return skillConfig{}, errSkillConfigUnavailable
	}
	// 对启用列表排序以保证下游比较与响应输出具有确定性顺序。
	slices.Sort(enabled)
	return skillConfig{Generation: generation, Registry: registry, Enabled: enabled}, nil
}

// selectConfiguredConversationSkill 在调用方事务内加载最新技能注册表，并结合会话与权限策略解析最终技能。
// The caller supplies an authenticated identity and a dedicated transaction.
func selectConfiguredConversationSkill(ctx context.Context, tx *sql.Tx, actor int64, id string, skillID *string, policy moderationPolicy) (configuredSkillSelection, error) {
	if tx == nil || actor < 1 || actor > 9007199254740991 {
		return configuredSkillSelection{}, errSkillConfigUnavailable
	}
	config, err := loadSkillRegistry(ctx, tx, actor)
	if err != nil {
		return configuredSkillSelection{}, err
	}
	skill, err := selectConversationSkill(ctx, tx, config.Registry, actor, id, skillID, policy)
	if err != nil {
		return configuredSkillSelection{}, err
	}
	return configuredSkillSelection{Generation: config.Generation, Skill: skill}, nil
}

// selectAIKnowledgeSkill 为知识问答会话解析并校验所选技能，返回对应的技能配置代次。
// The database connection and read transaction end before inference starts.
func (s OracleSessions) selectAIKnowledgeSkill(ctx context.Context, actor int64, id string, policy moderationPolicy, skillID *string) (int64, error) {
	return s.selectAISkillOperation(ctx, actor, id, policy, skillID, verifyConversationSchema)
}

// selectAIWritingSkill 为 AI 写作会话解析并校验所选技能，返回对应的技能配置代次。
func (s OracleSessions) selectAIWritingSkill(ctx context.Context, actor int64, id string, policy moderationPolicy, skillID *string) (int64, error) {
	return s.selectAISkillOperation(ctx, actor, id, policy, skillID, verifyConversationSchema)
}

// selectAISkillOperation 独占一条数据库连接执行 schema 校验与只读事务内的技能选择，
// 退出时显式回滚事务并关闭连接，确保异常清理失败时不会向调用方返回未确认的代次值。
func (s OracleSessions) selectAISkillOperation(ctx context.Context, actor int64, id string, policy moderationPolicy, skillID *string, verify func(context.Context, *sql.Conn) error) (generation int64, err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return 0, errSkillConfigUnavailable
	}
	defer func() {
		if conn.Close() != nil {
			generation = 0
			err = errSkillConfigUnavailable
		}
	}()
	if verify(ctx, conn) != nil {
		return 0, errConversationSchema
	}
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return 0, errSkillConfigUnavailable
	}
	defer func() {
		// 仅执行只读校验，事务固定回滚；若回滚失败则清空返回值并上报不可用错误。
		if tx.Rollback() != nil {
			generation = 0
			err = errSkillConfigUnavailable
		}
	}()
	selection, e := selectConfiguredConversationSkill(ctx, tx, actor, id, skillID, policy)
	if e != nil {
		return 0, e
	}
	return selection.Generation, nil
}
