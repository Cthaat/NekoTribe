// ai_skill_selection.go 定义内置 AI 技能目录、注册表构造与会话级技能解析逻辑。
// 在每次会话执行前根据会话用途、启用技能清单以及后端实时权限回调确定唯一合法技能及其允许的工具白名单。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// errSkillUnavailable 表示目标技能未注册、未启用、参数越界或当前操作者未通过后端授权校验。
var errSkillUnavailable = errors.New("SKILL_UNAVAILABLE")

// skillScope 描述一次技能选择请求关联的用户身份、会话用途、可选群组及知识范围上下文。
type skillScope struct {
	ActorID        int64
	Purpose        string
	GroupID        *int64
	KnowledgeScope knowledgeScope
}

// access 将技能作用域转换为会话输入结构，供通用会话参数校验与权限检查复用。
func (scope skillScope) access() conversationInput {
	return conversationInput{Purpose: scope.Purpose, GroupID: scope.GroupID, KnowledgeScope: scope.KnowledgeScope}
}

// skillSelection 表示最终通过校验与授权的技能选择结果，包含技能 ID、版本、选择方式与工具白名单。
type skillSelection struct {
	skillScope
	ID        string
	Version   int
	Selection string
	Tools     []string
}

// skillRegistry 持有当前配置中已启用的技能 ID 集合。
type skillRegistry struct{ enabled map[string]bool }

// skillDefinition 定义内置静态技能的标识符、绑定的会话用途、版本号与允许调用的工具集合。
type skillDefinition struct {
	id, purpose string
	version     int
	tools       []string
}

// skillDefinitions 声明系统支持的所有内置 AI 技能及其与会话用途的一对一映射关系。
var skillDefinitions = [...]skillDefinition{
	{id: "knowledge-answer", purpose: "knowledge", version: 1, tools: []string{"public_search"}},
	{id: "writing-draft", purpose: "writing", version: 1},
	{id: "group-brief", purpose: "group", version: 1, tools: []string{"public_search", "public_statistics"}},
	{id: "moderation-advice", purpose: "moderation", version: 1, tools: []string{"public_search"}},
}

// skillForPurpose 按会话用途查找唯一对应的内置技能定义。
func skillForPurpose(purpose string) (skillDefinition, bool) {
	for _, item := range skillDefinitions {
		if item.purpose == purpose {
			return item, true
		}
	}
	return skillDefinition{}, false
}

// knownSkill 判断给定技能 ID 是否属于内置静态技能清单。
func knownSkill(id string) bool {
	for _, item := range skillDefinitions {
		if item.id == id {
			return true
		}
	}
	return false
}

// newSkillRegistry 根据启用 ID 列表构建技能注册表；列表为 nil、含未知 ID 或重复 ID 时均拒绝构造。
func newSkillRegistry(enabled []string) (*skillRegistry, error) {
	if enabled == nil {
		return nil, errSkillUnavailable
	}
	out := &skillRegistry{enabled: map[string]bool{}}
	for _, id := range enabled {
		if !knownSkill(id) || out.enabled[id] {
			return nil, errSkillUnavailable
		}
		out.enabled[id] = true
	}
	return out, nil
}

// cloneSkillScope 对 GroupID 指针执行深拷贝，避免外部回调或返回值共享指针导致状态污染。
func cloneSkillScope(scope skillScope) skillScope {
	if scope.GroupID != nil {
		v := *scope.GroupID
		scope.GroupID = &v
	}
	return scope
}

// selectSkill 根据作用域用途与注册表启用状态解析目标技能，并通过后端授权回调确认调用方权限：
// 若调用方显式传入 id，必须与用途默认技能完全匹配（禁止跨用途指定技能），并将选择方式记为 explicit。
// Authorization must be supplied by the current backend, not by a client or model.
func (r *skillRegistry) selectSkill(ctx context.Context, scope skillScope, id *string, authorize func(context.Context, skillScope) error) (skillSelection, error) {
	item, ok := skillForPurpose(scope.Purpose)
	_, accessErr := validateConversationInput(scope.access())
	// 联合校验注册表有效、用途映射存在、用户与群组 ID 合法、显式技能匹配、技能已启用以及授权回调非空。
	if r == nil || !ok || scope.ActorID < 1 || scope.ActorID > 9007199254740991 || accessErr != nil || (scope.Purpose == "group" && *scope.GroupID > knowledgeMaxID) || (id != nil && (*id == "" || *id != item.id)) || !r.enabled[item.id] || authorize == nil {
		return skillSelection{}, errSkillUnavailable
	}
	scope = cloneSkillScope(scope)
	if ctx.Err() != nil || authorize(ctx, cloneSkillScope(scope)) != nil {
		return skillSelection{}, errSkillUnavailable
	}
	selection := "explicit"
	if id == nil {
		selection = "purpose-default"
	}
	return skillSelection{skillScope: cloneSkillScope(scope), ID: item.id, Version: item.version, Selection: selection, Tools: append([]string{}, item.tools...)}, nil
}

// selectConversationSkill 在数据库事务中重新读取会话归属与用途记录，并执行实时群组/审核权限校验以完成技能选择。
// The identity is authenticated by the caller; the owned conversation and its
// current group or moderation permission are reloaded from the transaction.
func selectConversationSkill(ctx context.Context, tx *sql.Tx, registry *skillRegistry, actor int64, id string, skillID *string, policy moderationPolicy) (skillSelection, error) {
	if tx == nil || actor < 1 || actor > 9007199254740991 || !conversationUUID.MatchString(id) {
		return skillSelection{}, errSkillUnavailable
	}
	record, err := readConversationRow(ctx, tx, actor, id, policy, false)
	if err != nil {
		return skillSelection{}, errSkillUnavailable
	}
	scope := skillScope{ActorID: actor, Purpose: record.Purpose, GroupID: record.GroupID, KnowledgeScope: record.KnowledgeScope}
	return registry.selectSkill(ctx, scope, skillID, func(ctx context.Context, s skillScope) error {
		return authorizeConversation(ctx, tx, s.ActorID, s.access(), policy)
	})
}
