// 群运营草稿与群情绪趋势共享的群内证据取证模块。
// 从嵌入契约加载 Oracle 查询模板并限制最多返回 8 条样本，对时间窗口元数据一致性、
// 样本字段完整性及权限空结果集进行严格校验，供 ai_group_draft.go 与 ai_group_sentiment.go 复用。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// maxGroupEvidenceInteger 为 JS 安全整数上限（2^53-1），用于限制 ID 与计数边界。
const maxGroupEvidenceInteger = 9007199254740991

// groupEvidenceTimestamp 匹配微秒精度 UTC 风格时间戳（YYYY-MM-DDTHH:MM:SS.ffffff）。
var groupEvidenceTimestamp = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}$`)

// groupEvidenceSQL 在启动时加载群取证 SQL 契约，并以外层 SELECT 包裹限制至多 8 行。
var groupEvidenceSQL = func() string {
	var spec struct{ Query string }
	if json.Unmarshal(contracts.AIGroupEvidence, &spec) != nil || spec.Query == "" {
		panic("invalid group evidence contract")
	}
	// go-oracledb classifies by the first SQL keyword and rejects standalone WITH.
	return "SELECT * FROM (" + spec.Query + ") WHERE ROWNUM <= 8"
}()

// groupEvidenceQuery 定义群内证据查询的回溯窗口、可选搜索词、摘要匹配模式及固定窗口截止时间。
type groupEvidenceQuery struct {
	LookbackDays int
	SearchTerm   *string
	MatchExcerpt bool
	WindowEnd    *string
}

// groupEvidenceExample 表示单条可见群帖或群评论的取证样本。
type groupEvidenceExample struct {
	Kind     string `json:"kind"`
	SourceID int64  `json:"source_id"`
	PostID   int64  `json:"post_id"`
	Excerpt  string `json:"excerpt"`
}

// groupEvidence 聚合单个时间窗口内的群发帖/评论统计与至多 8 条可见样本。
type groupEvidence struct {
	WindowStart   string                 `json:"window_start"`
	WindowEnd     string                 `json:"window_end"`
	PostsCount    int64                  `json:"posts_count"`
	CommentsCount int64                  `json:"comments_count"`
	Examples      []groupEvidenceExample `json:"examples"`
}

// actor is the authenticated user and groupID comes from the conversation.
// readGroupEvidence 校验查询参数后执行契约 SQL 拉取群内证据：
// 返回 0 行表示无群访问权限（errConversationForbidden）；单行全空样本列表示有权限但窗口内无匹配内容；
// 其余多行必须共享一致的窗口与计数元数据，且每条样本满足类型、ID 对应关系与 400 字符上限。
func readGroupEvidence(ctx context.Context, db interface {
	QueryContext(context.Context, string, ...interface{}) (*sql.Rows, error)
}, actor, groupID int64, query groupEvidenceQuery) (groupEvidence, error) {
	var evidence groupEvidence
	if actor < 1 || actor > maxGroupEvidenceInteger || groupID < 1 || groupID > maxGroupEvidenceInteger ||
		(query.LookbackDays != 7 && query.LookbackDays != 30) {
		return evidence, errConversationInvalid
	}
	if query.SearchTerm != nil {
		term := *query.SearchTerm
		if term == "" || len(term) > 256 || !utf8.ValidString(term) ||
			strings.IndexFunc(term, func(ch rune) bool { return ch < 32 || ch == 127 }) >= 0 {
			return evidence, errConversationInvalid
		}
	}
	if query.WindowEnd != nil && !groupEvidenceTimestamp.MatchString(*query.WindowEnd) {
		return evidence, errConversationInvalid
	}
	matchExcerpt := 0
	if query.MatchExcerpt {
		matchExcerpt = 1
	}
	rows, err := db.QueryContext(ctx, groupEvidenceSQL,
		sql.Named("actor_id", actor), sql.Named("group_id", groupID), sql.Named("lookback_days", query.LookbackDays),
		sql.Named("search_term", query.SearchTerm), sql.Named("match_excerpt", matchExcerpt), sql.Named("window_end", query.WindowEnd))
	if err != nil {
		return evidence, errSessionStore
	}
	defer rows.Close()
	evidence.Examples = make([]groupEvidenceExample, 0, 8)
	rowCount := 0
	emptyExamples := false
	for rows.Next() {
		rowCount++
		var start, end string
		var posts, comments int64
		var kind, excerpt sql.NullString
		var sourceID, postID sql.NullInt64
		if rows.Scan(&start, &end, &posts, &comments, &kind, &sourceID, &postID, &excerpt) != nil || rowCount > 8 {
			return groupEvidence{}, errSessionStore
		}
		// 首行确立并校验聚合时间窗与统计计数；后续所有行必须与首行元数据完全一致。
		if rowCount == 1 {
			if !groupEvidenceTimestamp.MatchString(start) || !groupEvidenceTimestamp.MatchString(end) ||
				start >= end || (query.WindowEnd != nil && end != *query.WindowEnd) ||
				posts < 0 || posts > maxGroupEvidenceInteger || comments < 0 || comments > maxGroupEvidenceInteger {
				return groupEvidence{}, errSessionStore
			}
			evidence.WindowStart, evidence.WindowEnd = start, end
			evidence.PostsCount, evidence.CommentsCount = posts, comments
		} else if emptyExamples || start != evidence.WindowStart || end != evidence.WindowEnd ||
			posts != evidence.PostsCount || comments != evidence.CommentsCount {
			return groupEvidence{}, errSessionStore
		}
		// 首行样本四列全为空是契约 SQL 的“有权限但窗口内无样本”占位信号，标记后不允许再出现后续行。
		if !kind.Valid && !sourceID.Valid && !postID.Valid && !excerpt.Valid && rowCount == 1 {
			emptyExamples = true
			continue
		}
		// 校验样本种类、ID 范围（帖子样本要求 source_id 与 post_id 相同）以及摘要合法性。
		if !kind.Valid || (kind.String != "post" && kind.String != "comment") || !sourceID.Valid || !postID.Valid ||
			sourceID.Int64 < 1 || sourceID.Int64 > maxGroupEvidenceInteger || postID.Int64 < 1 || postID.Int64 > maxGroupEvidenceInteger ||
			(kind.String == "post" && sourceID.Int64 != postID.Int64) || !excerpt.Valid || excerpt.String == "" ||
			!utf8.ValidString(excerpt.String) || utf8.RuneCountInString(excerpt.String) > 400 {
			return groupEvidence{}, errSessionStore
		}
		evidence.Examples = append(evidence.Examples, groupEvidenceExample{
			Kind: kind.String, SourceID: sourceID.Int64, PostID: postID.Int64, Excerpt: excerpt.String,
		})
	}
	if rows.Err() != nil {
		return groupEvidence{}, errSessionStore
	}
	// 契约 SQL 内联群成员/管理员权限过滤；0 行返回代表用户无权访问该群或群已失效。
	if rowCount == 0 {
		return groupEvidence{}, errConversationForbidden
	}
	return evidence, nil
}
