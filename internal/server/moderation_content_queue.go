// 本文件实现审核内容队列接口（GET /api/v2/moderation/content）的筛选解析、案件分页读取、
// 媒体/指派审核员/举报明细补全（hydration）以及可选情绪分析信号附加。
// 上下游交互：加载 contracts.ModerationContentQueueContract 契约；HTTP 处理器在审核权限通过后调用 ModerationContent，
// 当请求携带 sentiment_signal=1 且启用情绪服务时，进一步调用 addContentQueueSentiment 补全风险信号。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"sort"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// contentQueueSpec 对应内容审核队列契约，声明允许的状态、优先级、排序、时间范围枚举及 SQL 模板。
type contentQueueSpec struct {
	Statuses, Priorities, Sorts, Dates []string
	SQL                                map[string]string
}

// contentQueueContract 在初始化阶段加载并校验审核内容队列契约，解析失败则 panic。
var contentQueueContract = func() contentQueueSpec {
	var spec contentQueueSpec
	if err := json.Unmarshal(contracts.ModerationContentQueueContract, &spec); err != nil {
		panic("invalid moderation content queue contract")
	}
	return spec
}()

// contentQueueItem 表示返回给审核工作台的单条被举报帖子案件，聚合帖子正文、作者、媒体、指派人与全部举报明细。
type contentQueueItem struct {
	CaseID          int64              `json:"case_id"`
	PostID          int64              `json:"post_id"`
	Content         string             `json:"content"`
	Author          PublicUser         `json:"author"`
	Media           []PostMedia        `json:"media"`
	ReportCount     int64              `json:"report_count"`
	Reasons         []string           `json:"report_reasons"`
	Reports         []moderationReport `json:"reports"`
	Status          string             `json:"status"`
	Priority        string             `json:"priority"`
	Assigned        *PublicUser        `json:"assigned_to"`
	Created         string             `json:"created_at"`
	Updated         string             `json:"updated_at"`
	Reported        string             `json:"reported_at"`
	Likes           int64              `json:"likes_count"`
	Retweets        int64              `json:"retweets_count"`
	Replies         int64              `json:"replies_count"`
	SentimentSignal *sentimentSignal   `json:"sentiment_signal,omitempty"`
}

// contentQueueFilters 封装审核队列查询的归一化过滤条件与排序维度。
type contentQueueFilters struct{ Status, Priority, Reason, Search, Date, Sort string }

// contentQueueStore 抽象审核权限检查与内容审核队列查询的仓储接口。
type contentQueueStore interface {
	ModerationAllowed(context.Context, int64, moderationPolicy) (bool, error)
	ModerationContent(context.Context, int64, contentQueueFilters, SessionPage, StorageURLPolicy) ([]contentQueueItem, int64, error)
}

// contentQueueRow 在队列输出项基础上暂存可空的指派审核员 ID，供后续批量/逐条补全资料使用。
type contentQueueRow struct {
	contentQueueItem
	assigned sql.NullInt64
}

// contentQueueReader 组合公共资料查询与普通 SQL 查询能力，同时兼容 *sql.DB 与 *sql.Tx。
type contentQueueReader interface {
	publicProfileQueryer
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// readContentRows 按筛选条件与分页范围执行契约 list 查询，提取基础案件行、作者公开信息及总记录数；
// 当 post 为有效值时可复用于单帖精准查询，并跳过仅承载 total 的空占位行（id <= 0）。
func readContentRows(ctx context.Context, db contentQueueReader, viewer int64, post sql.NullInt64, f contentQueueFilters, page SessionPage) ([]contentQueueRow, int64, error) {
	rows, err := db.QueryContext(ctx, contentQueueContract.SQL["list"],
		sql.Named("post_id", post), sql.Named("status", nullablePostString(f.Status)),
		sql.Named("priority", nullablePostString(f.Priority)), sql.Named("reason", nullablePostString(f.Reason)),
		sql.Named("q", nullablePostString(f.Search)), sql.Named("date_range", f.Date), sql.Named("sort", f.Sort),
		sql.Named("viewer_id", viewer), sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items := []contentQueueRow{}
	var total int64
	for rows.Next() {
		var item contentQueueRow
		var id, post, count, likes, retweets, replies sql.NullInt64
		var content, status, priority, created, updated, reported sql.NullString
		author, err := scanPublicUser(rows, &id, &post, &content, &status, &priority, &item.assigned, &count,
			&created, &updated, &reported, &likes, &retweets, &replies, &total)
		if err != nil {
			return nil, 0, err
		}
		if id.Int64 <= 0 {
			continue
		}
		item.CaseID, item.PostID, item.ReportCount = id.Int64, post.Int64, count.Int64
		item.Likes, item.Retweets, item.Replies = likes.Int64, retweets.Int64, replies.Int64
		item.Content, item.Status, item.Priority = content.String, status.String, priority.String
		item.Created, item.Updated, item.Reported = created.String, updated.String, reported.String
		item.Author = author
		items = append(items, item)
	}
	return items, total, rows.Err()
}

// readContentReports 查询指定帖子下的全部原始举报记录行，供后续 hydrate 补全举报人信息。
func readContentReports(ctx context.Context, db contentQueueReader, post int64) ([]reportRow, error) {
	rows, err := db.QueryContext(ctx, contentQueueContract.SQL["reports"], sql.Named("target_type", "post"), sql.Named("target_id", post))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ignored int64
	var items []reportRow
	for rows.Next() {
		row, err := scanReport(rows, &ignored)
		if err != nil {
			return nil, err
		}
		items = append(items, row)
	}
	return items, rows.Err()
}

// ModerationContent 实现分页内容审核队列查询（不限定单个 post_id）。
func (s OracleSessions) ModerationContent(ctx context.Context, viewer int64, f contentQueueFilters, page SessionPage, storage StorageURLPolicy) ([]contentQueueItem, int64, error) {
	return readModerationContent(ctx, s.DB, viewer, sql.NullInt64{}, f, page, storage)
}

// readModerationContent 拉取案件主行并逐条补全关联实体：归一化作者头像、读取并归一化帖子媒体附件、
// 加载指派审核员公开资料、hydrate 关联举报明细并汇总去重排序后的举报原因列表。
func readModerationContent(ctx context.Context, db contentQueueReader, viewer int64, post sql.NullInt64, f contentQueueFilters, page SessionPage, storage StorageURLPolicy) ([]contentQueueItem, int64, error) {
	rows, total, err := readContentRows(ctx, db, viewer, post, f, page)
	if err != nil {
		return nil, 0, err
	}
	items := make([]contentQueueItem, 0, len(rows))
	for _, row := range rows {
		item := row.contentQueueItem
		item.Author.AvatarURL, err = normalizeAvatarURL(storage, item.Author.AvatarURL)
		if err != nil {
			return nil, 0, err
		}
		item.Media, err = readPostMedia(ctx, db, item.PostID)
		if err != nil {
			return nil, 0, err
		}
		for i := range item.Media {
			if err := normalizePostMedia(storage, &item.Media[i]); err != nil {
				return nil, 0, err
			}
		}
		if row.assigned.Valid {
			user, found, err := readPublicProfile(ctx, db, viewer, row.assigned.Int64)
			if err != nil {
				return nil, 0, err
			}
			if found {
				user.AvatarURL, err = normalizeAvatarURL(storage, user.AvatarURL)
				if err != nil {
					return nil, 0, err
				}
				item.Assigned = &user
			}
		}
		reports, err := readContentReports(ctx, db, item.PostID)
		if err != nil {
			return nil, 0, err
		}
		// 逐条补全举报人资料，并收集去重且字典序排序的举报原因摘要数组供前端标签展示。
		item.Reports = make([]moderationReport, 0, len(reports))
		item.Reasons = []string{}
		seen := map[string]bool{}
		for _, record := range reports {
			report, err := record.hydrate(ctx, db, viewer, storage)
			if err != nil {
				return nil, 0, err
			}
			item.Reports = append(item.Reports, report)
			if !seen[report.Reason] {
				item.Reasons = append(item.Reasons, report.Reason)
				seen[report.Reason] = true
			}
		}
		sort.Strings(item.Reasons)
		items = append(items, item)
	}
	return items, total, nil
}

// handleModerationContentQueue 处理 GET /api/v2/moderation/content 请求：
// 校验登录态与审核权限，按契约白名单归一化过滤参数，查询分页内容队列并在显式开启时附加情绪分析信号。
func handleModerationContentQueue(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	if r.URL.EscapedPath() != "/api/v2/moderation/content" || r.Method != http.MethodGet {
		return false
	}
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	serverError := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	store, ok := repo.(contentQueueStore)
	if !ok {
		serverError()
		return true
	}
	ctx := r.Context()
	allowed, err := store.ModerationAllowed(ctx, viewer, conversationPolicy(config.ModerationAllowAll, config.ModerationAdminAccounts))
	if err != nil {
		serverError()
		return true
	}
	if !allowed {
		respond(w, 403, 40301, "需要审核权限", nil)
		return true
	}
	params := parseSessionQuery(r.URL.RawQuery)
	// selectValue 按契约白名单规范化枚举查询参数：空值或 "all" 走 fallback，非白名单值回退至安全的 unknown 默认值。
	selectValue := func(key string, allowed []string, fallback, unknown string) string {
		value := listQueryString(params, key, fallback)
		if value == "" || value == "all" {
			return fallback
		}
		if slices.Contains(allowed, value) {
			return value
		}
		return unknown
	}
	spec := contentQueueContract
	filters := contentQueueFilters{
		Status: selectValue("status", spec.Statuses, "", "pending"), Priority: selectValue("priority", spec.Priorities, "", ""),
		Reason: selectValue("reason", moderationReportsContract.Reasons, "", "other"),
		Search: strings.TrimFunc(listQueryString(params, "q", ""), jsTrimSpace),
		Date:   selectValue("date_range", spec.Dates, "all", "all"), Sort: selectValue("sort", spec.Sorts, "newest", "newest"),
	}
	page := sessionPagination(params)
	data, total, err := store.ModerationContent(ctx, viewer, filters, page, config.Storage)
	if err != nil {
		serverError()
		return true
	}
	// 仅当显式传入 sentiment_signal=1 且服务端配置了情绪分析器时，按需附加内容情绪风险信号。
	if option := params["sentiment_signal"]; len(option) == 1 && option[0] == "1" && config.sentiment != nil {
		if source, ok := repo.(contentQueueSentimentSource); ok {
			addContentQueueSentiment(ctx, source, config.sentiment, viewer, data)
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "moderation content listed", "data": data,
		"meta": map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)}})
	return true
}
