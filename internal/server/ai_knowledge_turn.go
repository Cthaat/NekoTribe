// 单轮知识问答（RAG）的纯编排内核，通过依赖注入解耦数据库检索、回源水化、预算筛选与模型推理。
// 完整执行“发现候选 -> 首轮回源与分块校验 -> 索引失效回退刷新 -> 证据筛选 -> 模型推理 -> 推理后二次回源校验”，
// 确保送入模型的所有知识源在生成完毕后仍完全一致，否则以 errKnowledgeSourceChanged 中止交付。
package server

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

// 知识问答轮次编排错误：源内容在推理前后发生变更，或模型返回了空/超长/非法 UTF-8 回答。
var errKnowledgeSourceChanged = errors.New("knowledge source changed")
var errKnowledgeAnswerInvalid = errors.New("invalid knowledge answer")

// knowledgeTurnDeps 注入单轮知识问答各阶段回调，保持编排逻辑无状态且便于单测。
type knowledgeTurnDeps struct {
	discover       func(context.Context) ([]knowledgeSource, error)
	refreshStale   func(context.Context, []knowledgeSource) ([]knowledgeSource, error)
	hydrate        func(context.Context, []knowledgeCandidate) ([]knowledgeSource, error)
	selectEvidence func([]knowledgeSource, []knowledgeSource) ([]knowledgeSource, error)
	infer          func(context.Context, []knowledgeSource) (string, error)
}

// knowledgeTurnResult 承载单轮知识问答生成的原始回答文本、引用源以及受限范围的依赖守卫列表。
type knowledgeTurnResult struct {
	Answer       *string
	Sources      []knowledgeCandidate
	Dependencies []knowledgeCandidate
}

// knowledgeCandidates 从知识源切片提取对应的轻量候选引用列表。
func knowledgeCandidates(rows []knowledgeSource) []knowledgeCandidate {
	result := make([]knowledgeCandidate, 0, len(rows))
	for _, row := range rows {
		result = append(result, row.reference())
	}
	return result
}

// knowledgeKey 生成知识源在会话内的唯一去重键（"kind:id"）。
func knowledgeKey(kind string, id int64) string { return fmt.Sprintf("%s:%d", kind, id) }

// knowledgeChunkOffsets 收集命中条目中携带的索引分块序号，便于后续按分块位置截取证据片段。
func knowledgeChunkOffsets(hits []knowledgeSource) map[knowledgeCandidate]int {
	chunks := make(map[knowledgeCandidate]int)
	for _, hit := range hits {
		if hit.Chunk != nil {
			chunks[hit.reference()] = *hit.Chunk
		}
	}
	return chunks
}

// indexedKnowledgeChunk 按 640 字符步长、768 字符窗宽（128 字符重叠）从正文切出第 chunk 块；
// 分块越界、超出块号上限（102）或切片仅含空白时返回 nil，表明索引分块已与正文失配。
func indexedKnowledgeChunk(content string, chunk int) []rune {
	if chunk < 0 || chunk > 102 {
		return nil
	}
	characters := []rune(content)
	start := chunk * 640
	if start >= len(characters) {
		return nil
	}
	excerpt := characters[start:min(start+768, len(characters))]
	if strings.TrimFunc(string(excerpt), jsTrimSpace) == "" {
		return nil
	}
	return excerpt
}

// checkKnowledgeRows 校验回源结果集是候选集合的无重复子集，且每条记录的 reference() 与候选精确一致。
func checkKnowledgeRows(candidates []knowledgeCandidate, rows []knowledgeSource) error {
	if len(rows) > len(candidates) {
		return errKnowledgeInvalid
	}
	expected := make(map[string]knowledgeCandidate, len(candidates))
	for _, candidate := range candidates {
		expected[knowledgeKey(candidate.Kind, candidate.ID)] = candidate
	}
	seen := make(map[string]bool, len(rows))
	for _, row := range rows {
		key := knowledgeKey(row.Kind, row.ID)
		ref, ok := expected[key]
		if !ok || seen[key] || ref != row.reference() {
			return errKnowledgeInvalid
		}
		seen[key] = true
	}
	return nil
}

// Internal boundary; callers authenticate and release database connections before inference.
// runKnowledgeTurn 驱动单轮知识检索与生成的完整状态机：
// 若发现结果为空或全部失效返回 Answer == nil（不报错，供上层映射为证据不足）；
// 推理完成后必须二次回源并逐字段比对 PostID、GroupID 与 Content，防御推理期间的数据漂移。
func runKnowledgeTurn(ctx context.Context, deps knowledgeTurnDeps) (knowledgeTurnResult, error) {
	empty := knowledgeTurnResult{Sources: []knowledgeCandidate{}}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	discovered, err := deps.discover(ctx)
	if err != nil {
		return empty, err
	}
	if err = ctx.Err(); err != nil {
		return empty, err
	}
	// hydrateHits 校验候选并回源水化，同时过滤掉索引分块已越界或为空的陈旧命中。
	hydrateHits := func(hits []knowledgeSource) ([]knowledgeSource, error) {
		candidates := knowledgeCandidates(hits)
		if err := validateKnowledgeCandidates(1, candidates); err != nil {
			return nil, err
		}
		sources, err := deps.hydrate(ctx, append([]knowledgeCandidate(nil), candidates...))
		if err != nil {
			return nil, err
		}
		if err := checkKnowledgeRows(candidates, sources); err != nil {
			return nil, err
		}
		chunks := knowledgeChunkOffsets(hits)
		usable := make([]knowledgeSource, 0, len(sources))
		for _, source := range sources {
			chunk, indexed := chunks[source.reference()]
			if !indexed || indexedKnowledgeChunk(source.Content, chunk) != nil {
				usable = append(usable, source)
			}
		}
		return usable, ctx.Err()
	}
	sources, err := hydrateHits(discovered)
	if err != nil {
		return empty, err
	}
	// 发现阶段有命中但回源后全部失效（例如索引滞后于编辑/删除）时，触发词法回退刷新并重水化。
	if len(discovered) != 0 && len(sources) == 0 && deps.refreshStale != nil {
		refreshed, err := deps.refreshStale(ctx, discovered)
		if err != nil {
			return empty, err
		}
		if err := ctx.Err(); err != nil {
			return empty, err
		}
		if len(refreshed) != 0 {
			discovered = refreshed
			sources, err = hydrateHits(discovered)
			if err != nil {
				return empty, err
			}
		}
	}
	if len(sources) == 0 {
		return empty, nil
	}
	// 复制切片隔离外部回调修改，并在证据筛选后将基准 sources 对齐到实际送入模型的条目数。
	sources = append([]knowledgeSource(nil), sources...)
	evidence := sources
	if deps.selectEvidence != nil {
		evidence, err = deps.selectEvidence(sources, discovered)
		if err != nil {
			return empty, err
		}
		sources = sources[:len(evidence)]
	}
	used := knowledgeCandidates(sources)
	answer, err := deps.infer(ctx, append([]knowledgeSource(nil), evidence...))
	if err != nil {
		return empty, err
	}
	if err = ctx.Err(); err != nil {
		return empty, err
	}
	if answer == "" || len(answer) > 65536 || !utf8.ValidString(answer) {
		return empty, errKnowledgeAnswerInvalid
	}
	// 推理后二次回源并比对完整字段，防止推理耗时窗口内源内容被编辑、迁移或权限撤回。
	after, err := deps.hydrate(ctx, append([]knowledgeCandidate(nil), used...))
	if err != nil {
		return empty, err
	}
	if err = checkKnowledgeRows(used, after); err != nil {
		return empty, err
	}
	if err = ctx.Err(); err != nil {
		return empty, err
	}
	current := make(map[string]knowledgeSource, len(after))
	for _, row := range after {
		current[knowledgeKey(row.Kind, row.ID)] = row
	}
	if len(after) != len(sources) {
		return empty, errKnowledgeSourceChanged
	}
	for _, row := range sources {
		currentRow, ok := current[knowledgeKey(row.Kind, row.ID)]
		if !ok || currentRow.PostID != row.PostID || currentRow.GroupID != row.GroupID || currentRow.Content != row.Content {
			return empty, errKnowledgeSourceChanged
		}
	}
	return knowledgeTurnResult{Answer: &answer, Sources: used}, nil
}
