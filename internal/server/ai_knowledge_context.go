// 本文件负责在字节预算与知识源配额约束下裁剪多轮知识问答上下文，并生成待校验的不可变快照。
// 上游由 ai_knowledge_service.go 在组装模型请求前调用，确保纳入 Prompt 的历史消息连续、版本一致，
// 且所有历史引用/依赖都会在推理前后被重新水合核验，防止已撤回或越权知识经历史对话回流。
package server

import (
	"slices"
	"unicode/utf8"
)

// knowledgeModelMessage 表示发送给大模型的单条历史对话消息（仅保留 role 与 content）。
type knowledgeModelMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// knowledgeContext 封装裁剪后的单轮上下文：
// Question 为当前用户提问，History 为按时间正序排列的历史对话，Sources 为待二次核验的去重历史来源，
// Snapshot 为深拷贝的原始历史消息后缀，供持久化审计留存。
type knowledgeContext struct {
	Question string
	History  []knowledgeModelMessage
	Sources  []knowledgeCandidate
	Snapshot []conversationHistoryMessage
}

// knowledgeCitationReferences 将带定位信息的引用列表投影为用于版本比对的 knowledgeCandidate 切片。
func knowledgeCitationReferences(citations []knowledgeCitation) []knowledgeCandidate {
	refs := make([]knowledgeCandidate, 0, len(citations))
	for _, c := range citations {
		refs = append(refs, c.reference())
	}
	return refs
}

// jsJSONStringSize counts JSON.stringify UTF-8 bytes without Go's HTML or U+2028 escaping.
// 与前端/跨后端契约保持一致：计算包含首尾引号在内的 JSON 字符串 UTF-8 字节长度，
// 控制字符按 \uXXXX 计 6 字节，常见转义字符计 2 字节。
func jsJSONStringSize(value string) int {
	size := 2
	for _, r := range value {
		switch {
		case r == '"' || r == '\\' || r == '\b' || r == '\f' || r == '\n' || r == '\r' || r == '\t':
			size += 2
		case r < 0x20:
			size += 6
		default:
			size += utf8.RuneLen(r)
		}
	}
	return size
}

// selectKnowledgeContext retains a recent contiguous suffix and copies the exact inputs to be guarded.
// 从近期会话消息尾部向前选取在 maxBytes 字节预算与 maxSources 来源数上限内的最长连续后缀；
// 在裁剪前会对整段消息的序列递增性、角色约束、引用位置与依赖覆盖关系执行完整校验。
func selectKnowledgeContext(messages []conversationHistoryMessage, maxBytes, maxSources int) (knowledgeContext, error) {
	if len(messages) == 0 || len(messages) > 50 || maxBytes < 0 || maxSources < 0 || maxSources > 20 {
		return knowledgeContext{}, errKnowledgeConversationContext
	}
	// 逐条校验历史消息结构：序列严格递增、内容有效 UTF-8，且 assistant 必须附带合法引用而 user 不得携带引用。
	var previous int64
	for _, message := range messages {
		if message.SequenceNo <= previous || message.SequenceNo > 9999999999 || (message.Role != "user" && message.Role != "assistant") || message.Content == "" || !utf8.ValidString(message.Content) {
			return knowledgeContext{}, errKnowledgeConversationContext
		}
		previous = message.SequenceNo
		if message.Role == "assistant" {
			if len(message.Citations) == 0 || len(message.Citations) > 20 {
				return knowledgeContext{}, errKnowledgeConversationContext
			}
			for _, c := range message.Citations {
				if !validKnowledgeLocation(c.Kind, c.ID, c.PostID, c.GroupID) {
					return knowledgeContext{}, errKnowledgeConversationContext
				}
			}
			refs := knowledgeCitationReferences(message.Citations)
			if validateKnowledgeCandidates(1, refs) != nil {
				return knowledgeContext{}, errKnowledgeConversationContext
			}
			// 若存在受限范围依赖列表，则依赖集合本身必须合法且完整覆盖该消息的所有显式引用。
			if len(message.KnowledgeDependencies) > 0 && (validateKnowledgeCandidates(1, message.KnowledgeDependencies) != nil || !knowledgeContainsReferences(message.KnowledgeDependencies, refs)) {
				return knowledgeContext{}, errKnowledgeConversationContext
			}
		} else if message.Citations != nil || len(message.KnowledgeDependencies) > 0 {
			return knowledgeContext{}, errKnowledgeConversationContext
		}
	}
	// 最新一条消息必须是等待回答的用户提问；先验证仅含当前提问的最小 JSON 外壳是否已超预算。
	last := messages[len(messages)-1]
	if last.Role != "user" {
		return knowledgeContext{}, errKnowledgeConversationContext
	}
	result := knowledgeContext{Question: last.Content, History: []knowledgeModelMessage{}, Sources: []knowledgeCandidate{}}
	size := len(`{"question":`) + jsJSONStringSize(last.Content) + len(`,"history":[]}`)
	if size > maxBytes {
		return knowledgeContext{}, errKnowledgeContextTooLarge
	}
	// 从倒数第二条向前贪心纳入历史消息，一旦超出字节或来源上限立即停止，保持后缀连续。
	versions := map[string]string{}
	first := len(messages) - 1
	for i := len(messages) - 2; i >= 0; i-- {
		message := messages[i]
		// 估算该条历史消息序列化为 {"role":...,"content":...} 所需的增量字节数（非首条需加逗号）。
		itemSize := len(`{"role":`) + jsJSONStringSize(message.Role) + len(`,"content":`) + jsJSONStringSize(message.Content) + 1
		if len(result.History) > 0 {
			itemSize++
		}
		if size+itemSize > maxBytes {
			break
		}
		newSources := []knowledgeCandidate{}
		// 受限范围消息优先追踪完整 KnowledgeDependencies，否则退回到显式 Citations。
		refs := message.KnowledgeDependencies
		if len(refs) == 0 {
			refs = knowledgeCitationReferences(message.Citations)
		}
		for _, c := range refs {
			key := knowledgeKey(c.Kind, c.ID)
			if version, ok := versions[key]; ok {
				// 同一知识源在历史窗口内出现不同版本说明上下文跨版本混杂，直接拒绝。
				if version != c.Version {
					return knowledgeContext{}, errKnowledgeConversationContext
				}
				continue
			}
			newSources = append(newSources, c)
		}
		if len(result.Sources)+len(newSources) > maxSources {
			break
		}
		for _, source := range newSources {
			versions[knowledgeKey(source.Kind, source.ID)] = source.Version
			result.Sources = append(result.Sources, source)
		}
		// 头插恢复时间正序，并记录最左边界下标 first。
		result.History = append([]knowledgeModelMessage{{Role: message.Role, Content: message.Content}}, result.History...)
		first = i
		size += itemSize
	}
	// 深拷贝被选中的消息切片及其嵌套引用/依赖，隔离外部可变状态。
	result.Snapshot = append([]conversationHistoryMessage(nil), messages[first:]...)
	for i := range result.Snapshot {
		if result.Snapshot[i].Citations != nil {
			result.Snapshot[i].Citations = append([]knowledgeCitation(nil), result.Snapshot[i].Citations...)
		}
		result.Snapshot[i].KnowledgeDependencies = slices.Clone(result.Snapshot[i].KnowledgeDependencies)
	}
	return result, nil
}
