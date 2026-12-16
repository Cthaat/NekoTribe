// 本文件为审核内容队列补充情绪分析风险信号（SentimentSignal）。
// 上下游交互：由 moderation_content_queue.go 在请求启用情绪分析时调用 addContentQueueSentiment；
// 通过 contentQueueSentimentSource（由 OracleSessions 实现）读取帖子文本摘要，再批量请求 sentimentClient 推理并原地回填结果。
// 关键不变量：情绪分析属于尽力而为（best-effort）增强逻辑，超时、超限、服务不可用或读取失败均静默降级，不阻塞审核队列主响应。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// contentQueueSentimentSource 抽象从存储层按审核员可见范围提取帖子情绪分析摘要的只读能力。
type contentQueueSentimentSource interface {
	readContentQueueSentiment(context.Context, int64, int64) (string, error)
}

// readContentQueueSentiment 按审核员与帖子 ID 查询用于情绪推理的文本摘要；
// 帖子不可见或不存在（sql.ErrNoRows）时返回空串与 nil，由上层跳过采样。
func (s OracleSessions) readContentQueueSentiment(ctx context.Context, viewer, postID int64) (string, error) {
	var excerpt sql.NullString
	err := s.DB.QueryRowContext(ctx, sentimentContract.QueuePostQuery, sql.Named("viewer_id", viewer), sql.Named("post_id", postID)).Scan(&excerpt)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return excerpt.String, err
}

// addContentQueueSentiment 为队列项批量补全情绪信号（原地写入 items[i].SentimentSignal）。
// 仅在情绪客户端可用且队列非空时生效，整体受 sentimentTimeout() 预算与 MaxSamples 上限约束。
func addContentQueueSentiment(ctx context.Context, source contentQueueSentimentSource, client *sentimentClient, viewer int64, items []contentQueueItem) {
	if !client.available() || len(items) == 0 {
		return
	}
	// 为摘要读取与批量推理设置统一超时上限，防止慢依赖拖垮审核队列接口。
	bounded, cancel := context.WithTimeout(ctx, sentimentTimeout())
	defer cancel()
	texts := make([]string, 0, sentimentContract.MaxSamples)
	indices := make([]int, 0, sentimentContract.MaxSamples)
	for i, item := range items {
		if len(texts) == sentimentContract.MaxSamples || bounded.Err() != nil {
			break
		}
		// 过滤超出 JavaScript 安全整数范围（2^53 - 1）或非正数的非法帖子 ID。
		if item.PostID < 1 || item.PostID > 9007199254740991 {
			continue
		}
		excerpt, err := source.readContentQueueSentiment(bounded, viewer, item.PostID)
		if err != nil {
			// 数据库读取报错或超时时直接中止情绪补全，保留已返回队列数据。
			return
		}
		if !validSentimentExcerpt(excerpt) {
			continue
		}
		texts = append(texts, excerpt)
		indices = append(indices, i)
	}
	// 仅在批量推理成功返回完整信号切片时按原下标回填，保证索引与样本一一对应。
	if signals, ok := client.predictBatch(bounded, texts); ok {
		for j, index := range indices {
			items[index].SentimentSignal = &signals[j]
		}
	}
}
