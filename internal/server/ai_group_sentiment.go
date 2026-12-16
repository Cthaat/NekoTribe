// 群运营草稿的可选社区情绪趋势分析模块。
// 在当前证据窗口基础上向前补齐等长对比窗口，批量调用情绪分类服务计算正/中/负面分布与负面占比变化，
// 并生成双窗口联立证据摘要供落库复核；服务不可用或超时时静默降级，不阻塞主草稿生成。
package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
)

// groupSentimentWindow 统计单个回溯窗口内可见样本的情绪分类计数分布。
type groupSentimentWindow struct {
	WindowStart string `json:"window_start"`
	WindowEnd   string `json:"window_end"`
	SampleSize  int    `json:"sample_size"`
	Positive    int    `json:"positive"`
	Neutral     int    `json:"neutral"`
	Negative    int    `json:"negative"`
}

// groupSentimentReport 为注入给模型的双窗口情绪对比报告；
// 仅当当前窗口与上一窗口均有有效样本时才填充 NegativeShareChange（当前负面占比减上期负面占比）。
type groupSentimentReport struct {
	Status              string               `json:"status"`
	Current             groupSentimentWindow `json:"current"`
	Previous            groupSentimentWindow `json:"previous"`
	NegativeShareChange *float64             `json:"negative_share_change"`
}

// groupSentimentSampleCount 计算单窗口参与情绪分类的样本数（受契约 SamplePerWindow 上限约束）。
func groupSentimentSampleCount(evidence groupEvidence) int {
	return min(len(evidence.Examples), sentimentContract.SamplePerWindow)
}

// groupSentimentSourceDigest 对参与情绪分类的当前与历史双窗口截断样本分别求摘要后合并哈希，
// 用于草稿落库与历史回放时校验情绪分析依据是否发生漂移。
func groupSentimentSourceDigest(current, previous groupEvidence) string {
	current.Examples = current.Examples[:groupSentimentSampleCount(current)]
	previous.Examples = previous.Examples[:groupSentimentSampleCount(previous)]
	digest := sha256.Sum256([]byte(groupEvidenceDigest(current) + "\n" + groupEvidenceDigest(previous)))
	return hex.EncodeToString(digest[:])
}

// summarizeGroupSentimentWindow 汇总单个时间窗口内情绪模型输出的标签频次。
func summarizeGroupSentimentWindow(evidence groupEvidence, signals []sentimentSignal) groupSentimentWindow {
	window := groupSentimentWindow{WindowStart: evidence.WindowStart, WindowEnd: evidence.WindowEnd, SampleSize: len(signals)}
	for _, signal := range signals {
		switch signal.Label {
		case "positive":
			window.Positive++
		case "neutral":
			window.Neutral++
		case "negative":
			window.Negative++
		}
	}
	return window
}

// summarizeGroupSentiment 按当前窗口样本数切分批量预测信号，分别聚合两期窗口并计算负面占比变化量。
func summarizeGroupSentiment(current, previous groupEvidence, signals []sentimentSignal) groupSentimentReport {
	boundary := groupSentimentSampleCount(current)
	report := groupSentimentReport{Status: "available", Current: summarizeGroupSentimentWindow(current, signals[:boundary]),
		Previous: summarizeGroupSentimentWindow(previous, signals[boundary:])}
	if boundary > 0 && report.Previous.SampleSize > 0 {
		change := float64(report.Current.Negative)/float64(boundary) - float64(report.Previous.Negative)/float64(report.Previous.SampleSize)
		report.NegativeShareChange = &change
	}
	return report
}

// groupSentimentEvidenceStore 定义情绪分析用于读取历史对比窗口群证据的存储接口。
type groupSentimentEvidenceStore interface {
	loadGroupSentimentWindow(context.Context, int64, string, groupEvidenceQuery, moderationPolicy) (groupEvidence, error)
}

// loadGroupSentimentWindow 在只读回滚事务中复核群会话权限，并读取指定历史窗口的群证据。
func (s OracleSessions) loadGroupSentimentWindow(ctx context.Context, actor int64, id string, query groupEvidenceQuery, policy moderationPolicy) (groupEvidence, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return groupEvidence{}, errSessionStore
	}
	defer tx.Rollback()
	record, err := readConversationRow(ctx, tx, actor, id, policy, false)
	if err != nil {
		return groupEvidence{}, err
	}
	if record.Purpose != "group" || record.GroupID == nil {
		return groupEvidence{}, errConversationForbidden
	}
	return readGroupEvidence(ctx, tx, actor, *record.GroupID, query)
}

// groupSentimentEvidenceQuery 以当前窗口起点作为上一窗口终点，构造无缝衔接的等长历史对比查询。
func groupSentimentEvidenceQuery(kind string, term *string, matchExcerpt bool, current groupEvidence) groupEvidenceQuery {
	return groupEvidenceQuery{LookbackDays: groupDraftContract.LookbackDays[kind], SearchTerm: term, MatchExcerpt: matchExcerpt, WindowEnd: &current.WindowStart}
}

// groupSentiment 在独立超时上下文中拉取历史对比窗口、批量预测两期样本情绪并生成摘要；
// 任何前置能力缺失、查询错误或模型调用失败均降级返回 nil, ""，保证主草稿流程可用。
func groupSentiment(ctx context.Context, store groupDraftStore, client *sentimentClient, actor int64, id string, policy moderationPolicy, request groupDraftRequest, current groupEvidence) (*groupSentimentReport, string) {
	lookup, supported := store.(groupSentimentEvidenceStore)
	if !supported || !client.available() {
		return nil, ""
	}
	bounded, cancel := context.WithTimeout(ctx, sentimentTimeout())
	defer cancel()
	query := groupSentimentEvidenceQuery(request.Kind, request.searchTerm, request.searchTerm != nil, current)
	previous, err := lookup.loadGroupSentimentWindow(bounded, actor, id, query, policy)
	if err != nil {
		return nil, ""
	}
	// 按“当前窗口在前、历史窗口在后”的固定顺序拼接文本，便于返回后按 boundary 切分汇总。
	texts := make([]string, 0, sentimentContract.MaxSamples)
	for _, window := range []groupEvidence{current, previous} {
		for _, row := range window.Examples[:groupSentimentSampleCount(window)] {
			texts = append(texts, row.Excerpt)
		}
	}
	signals, ok := client.predictBatch(bounded, texts)
	if !ok {
		return nil, ""
	}
	report := summarizeGroupSentiment(current, previous, signals)
	return &report, groupSentimentSourceDigest(current, previous)
}
