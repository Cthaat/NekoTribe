// 本文件负责解析与强校验知识问答模型输出的 JSON 回答及引用列表。
// 上游由 ai_knowledge_service.go 在模型推理完成后调用，也供 ai_knowledge_history.go 还原历史消息复用；
// 通过白名单比对与去重约束，确保每条引用都精确指向本轮已水合且权限验证通过的知识源，防止模型幻觉或越权引用。
package server

import (
	"errors"
	"math"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// errKnowledgeCitations 表示模型输出的回答 JSON 格式无效或引用未能通过白名单/去重校验。
var errKnowledgeCitations = errors.New("invalid knowledge citations")

// parseKnowledgeAnswer 以完整引用对象模式解析知识问答 JSON，用于非结构化输出模型及历史消息还原。
func parseKnowledgeAnswer(text string, verified []knowledgeCandidate) (knowledgeTurnResult, error) {
	return parseKnowledgeCitations(text, verified, false)
}

// parseKnowledgeCitations 解析模型返回的回答与引用数组，并对照 verified 已验证候选源执行严格校验。
// 参数 numbered 为 true 时按 1-based 整数编号映射 verified（structured-output 模式），为 false 时按完整引用对象解码；
// 要求对象仅含 answer 与 citations 两键、answer 非空且不超过 65536 字节、引用数量在 1..20 之间且不得重复或越界。
func parseKnowledgeCitations(text string, verified []knowledgeCandidate, numbered bool) (knowledgeTurnResult, error) {
	// 使用受限深度的标量 JSON 解码，阻断异常嵌套载荷。
	value, ok := ai.DecodeScalarJSON([]byte(text), 4)
	if !ok {
		return knowledgeTurnResult{}, errKnowledgeCitations
	}
	object, ok := value.(map[string]any)
	if !ok || len(object) != 2 {
		return knowledgeTurnResult{}, errKnowledgeCitations
	}
	answer, ok := object["answer"].(string)
	if !ok || strings.TrimFunc(answer, jsTrimSpace) == "" || len(answer) > 65536 {
		return knowledgeTurnResult{}, errKnowledgeCitations
	}
	citations, ok := object["citations"].([]any)
	if !ok || len(citations) < 1 || len(citations) > 20 {
		return knowledgeTurnResult{}, errKnowledgeCitations
	}
	// 构建本轮允许被引用的候选源白名单，并追踪已出现引用以禁止重复。
	allowed := make(map[knowledgeCandidate]bool, len(verified))
	for _, candidate := range verified {
		allowed[candidate] = true
	}
	seen := make(map[knowledgeCandidate]bool, len(citations))
	result := make([]knowledgeCandidate, 0, len(citations))
	for _, raw := range citations {
		var candidate knowledgeCandidate
		if numbered {
			// 编号模式要求引用为落在 [1, len(verified)] 内的精确整数，避免浮点截断误判。
			reference, ok := raw.(float64)
			if !ok || reference < 1 || reference > float64(len(verified)) || math.Trunc(reference) != reference {
				return knowledgeTurnResult{}, errKnowledgeCitations
			}
			candidate = verified[int(reference)-1]
		} else {
			// 对象模式还原完整的 kind/id/version（群文档还包含 group_id/revision）结构。
			var valid bool
			candidate, valid = decodeKnowledgeReference(raw)
			if !valid {
				return knowledgeTurnResult{}, errKnowledgeCitations
			}
		}
		// 拒绝未在本轮验证集合中出现或重复引用的条目。
		if !allowed[candidate] || seen[candidate] {
			return knowledgeTurnResult{}, errKnowledgeCitations
		}
		seen[candidate] = true
		result = append(result, candidate)
	}
	return knowledgeTurnResult{Answer: &answer, Sources: result}, nil
}
