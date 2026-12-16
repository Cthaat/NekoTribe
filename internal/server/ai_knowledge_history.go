// 本文件负责知识问答助手消息的信封编解码与历史安全还原。
// 持久化时将答案、显式引用（v1）及受限范围完整依赖（v2）编码为限长 JSON；
// 读取还原时必须通过当前查看者的 hydrate 回调实时重验每个来源的可见性与内容版本，防止已删除或越权内容在历史中回显。
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// errKnowledgeHistory 表示持久化的知识问答历史信封格式损坏、版本非法或依赖关系不自洽。
var errKnowledgeHistory = errors.New("invalid knowledge history")

// knowledgeHistoryEnvelope 为知识问答助手消息的持久化 JSON 信封格式。
// Version=1 仅包含显式 Sources；Version=2 额外记录受限范围（个人/群）全部参与推理的 Dependencies。
type knowledgeHistoryEnvelope struct {
	Version      int                  `json:"version"`
	Answer       string               `json:"answer"`
	Sources      []knowledgeCandidate `json:"sources"`
	Dependencies []knowledgeCandidate `json:"dependencies,omitempty"`
}

// encodeKnowledgeMessage 编码不含额外依赖列表的 v1 知识问答消息信封。
func encodeKnowledgeMessage(answer string, sources []knowledgeCandidate) (string, error) {
	return encodeKnowledgeMessageWithDependencies(answer, sources, nil)
}

// encodeKnowledgeMessageWithDependencies 校验答案与引用合法性后将其序列化为紧凑 JSON（不转义 HTML）。
// 若传入 dependencies，则校验其完整覆盖 sources 并将信封版本升级为 2；最终密文长度不得超过 65536 字节。
func encodeKnowledgeMessageWithDependencies(answer string, sources, dependencies []knowledgeCandidate) (string, error) {
	if !utf8.ValidString(answer) || strings.TrimFunc(answer, jsTrimSpace) == "" || len(answer) > 65536 || len(sources) == 0 || validateKnowledgeCandidates(1, sources) != nil {
		return "", errKnowledgeHistory
	}
	version := 1
	if len(dependencies) > 0 {
		if validateKnowledgeCandidates(1, dependencies) != nil || !knowledgeContainsReferences(dependencies, sources) {
			return "", errKnowledgeHistory
		}
		version = 2
	}
	var output bytes.Buffer
	encoder := json.NewEncoder(&output)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(knowledgeHistoryEnvelope{Version: version, Answer: answer, Sources: sources, Dependencies: dependencies}) != nil {
		return "", errKnowledgeHistory
	}
	encoded := strings.TrimSuffix(output.String(), "\n")
	if len(encoded) > 65536 {
		return "", errKnowledgeHistory
	}
	return encoded, nil
}

// knowledgeContainsReferences 检查集合 all 是否包含 required 中的全部知识源引用（含版本号精确匹配）。
func knowledgeContainsReferences(all, required []knowledgeCandidate) bool {
	for _, ref := range required {
		if !slices.Contains(all, ref) {
			return false
		}
	}
	return true
}

// knowledgeCitation 表示面向前端展示与上下文追踪的已验证引用，附带帖子/群组定位字段及文档修订号。
type knowledgeCitation struct {
	Kind     string `json:"kind"`
	ID       int64  `json:"id"`
	Version  string `json:"version"`
	PostID   int64  `json:"post_id,omitempty"`
	GroupID  int64  `json:"group_id,omitempty"`
	Revision int64  `json:"-"`
}

// knowledgeRestored 封装历史消息还原结果，包含原始答案/引用/依赖以及回填定位信息后的 Citations。
type knowledgeRestored struct {
	knowledgeTurnResult
	Citations []knowledgeCitation
}

// restoreKnowledgeMessage 解码持久化的知识问答信封，并通过 hydrate 回调按当前查看者权限重验来源版本。
// 若信封结构不合法返回 errKnowledgeHistory；若任一引用或依赖已不可见、已修改或定位无效，则返回 errKnowledgeSourceChanged。
func restoreKnowledgeMessage(ctx context.Context, encoded string, hydrate func(context.Context, []knowledgeCandidate) ([]knowledgeSource, error)) (knowledgeRestored, error) {
	if len(encoded) > 65536 {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	value, ok := ai.DecodeScalarJSON([]byte(encoded), 4)
	if !ok {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	body, ok := value.(map[string]any)
	if !ok {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	// 按信封版本严格限定顶层键数量，防止未知字段注入或降级伪造。
	var dependencies []knowledgeCandidate
	switch body["version"] {
	case float64(1):
		if len(body) != 3 {
			return knowledgeRestored{}, errKnowledgeHistory
		}
	case float64(2):
		if len(body) != 4 {
			return knowledgeRestored{}, errKnowledgeHistory
		}
		dependencies = decodeKnowledgeReferences(body["dependencies"])
		if len(dependencies) == 0 {
			return knowledgeRestored{}, errKnowledgeHistory
		}
	default:
		return knowledgeRestored{}, errKnowledgeHistory
	}
	answer, ok := body["answer"].(string)
	if !ok {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	candidates := decodeKnowledgeReferences(body["sources"])
	if len(candidates) == 0 {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	// 复用在线回答解析器统一校验 answer 与 sources 契约规则。
	packed, err := json.Marshal(map[string]any{"answer": answer, "citations": candidates})
	if err != nil {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	message, err := parseKnowledgeAnswer(string(packed), candidates)
	if err != nil {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	// v2 信封需要水合并核验全部 dependencies（确保涵盖未直接引用但影响推理的受限证据）。
	refs := message.Sources
	if len(dependencies) > 0 {
		if !knowledgeContainsReferences(dependencies, refs) {
			return knowledgeRestored{}, errKnowledgeHistory
		}
		refs = dependencies
	}
	rows, err := hydrate(ctx, slices.Clone(refs))
	if err != nil {
		return knowledgeRestored{}, err
	}
	if len(rows) != len(refs) || checkKnowledgeRows(refs, rows) != nil {
		return knowledgeRestored{}, errKnowledgeSourceChanged
	}
	// 建立索引并核对每条水合来源的定位字段，随后为每条显式引用组装展示用的 knowledgeCitation。
	byKey := make(map[string]knowledgeSource, len(rows))
	for _, row := range rows {
		if !validKnowledgeLocation(row.Kind, row.ID, row.PostID, row.GroupID) {
			return knowledgeRestored{}, errKnowledgeSourceChanged
		}
		byKey[knowledgeKey(row.Kind, row.ID)] = row
	}
	citations := make([]knowledgeCitation, 0, len(message.Sources))
	for _, ref := range message.Sources {
		row := byKey[knowledgeKey(ref.Kind, ref.ID)]
		citations = append(citations, knowledgeCitation{Kind: ref.Kind, ID: ref.ID, Version: ref.Version, PostID: row.PostID, GroupID: row.GroupID, Revision: row.Revision})
	}
	message.Dependencies = dependencies
	return knowledgeRestored{knowledgeTurnResult: message, Citations: citations}, nil
}

// decodeKnowledgeReferences 将解码后的 JSON 数组转换为非空、去重且不超过 20 项的 knowledgeCandidate 列表。
func decodeKnowledgeReferences(value any) []knowledgeCandidate {
	raw, ok := value.([]any)
	if !ok || len(raw) == 0 || len(raw) > 20 {
		return nil
	}
	refs := make([]knowledgeCandidate, 0, len(raw))
	for _, item := range raw {
		ref, valid := decodeKnowledgeReference(item)
		if !valid {
			return nil
		}
		refs = append(refs, ref)
	}
	if validateKnowledgeCandidates(1, refs) != nil {
		return nil
	}
	return refs
}

// decodeKnowledgeReference 解码单条知识源引用对象：
// 群知识文档严格要求 5 个字段（kind/version/doc_id/group_id/revision），其余类型严格要求 3 个字段（kind/version/id），
// 并校验数值字段为合法正整数且整体通过候选源校验。
func decodeKnowledgeReference(value any) (knowledgeCandidate, bool) {
	object, ok := value.(map[string]any)
	if !ok {
		return knowledgeCandidate{}, false
	}
	kind, kindOK := object["kind"].(string)
	version, versionOK := object["version"].(string)
	integer := func(key string, max int64) int64 {
		n, ok := object[key].(float64)
		if !ok || n < 1 || n > float64(max) || math.Trunc(n) != n {
			return 0
		}
		return int64(n)
	}
	ref := knowledgeCandidate{Kind: kind, Version: version}
	if kind == knowledgeDocKind && len(object) == 5 {
		ref.ID, ref.GroupID, ref.Revision = integer("doc_id", knowledgeMaxID), integer("group_id", knowledgeMaxID), integer("revision", knowledgeMaxID)
	} else if len(object) == 3 {
		ref.ID = integer("id", knowledgeMaxID)
	} else {
		return knowledgeCandidate{}, false
	}
	return ref, kindOK && versionOK && validateKnowledgeCandidates(1, []knowledgeCandidate{ref}) == nil
}
