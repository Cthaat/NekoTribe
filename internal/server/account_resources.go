// 本文件实现当前登录用户的资源用量统计（GET /api/v2/users/me/usage）与账号数据导出（GET /api/v2/users/me/export）。
// 数据库查询语句由嵌入的契约文件 AccountResourcesContract 统一定义；AI 配额分钟级实时已用量由 Redis 配额组件补充读取，
// 导出接口支持 JSON 与 Markdown 两种附件下载格式。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"github.com/redis/go-redis/v9"
)

// accountResourceSQL 在启动时从嵌入的 JSON 契约解码账号资源统计与导出的 SQL 模板。
var accountResourceSQL = func() map[string]string {
	var spec struct{ SQL map[string]string }
	if err := json.Unmarshal(contracts.AccountResourcesContract, &spec); err != nil {
		panic("invalid account resources contract")
	}
	return spec.SQL
}()

// accountQuota 描述当前用户在分钟窗口内的 AI 配额消耗、上限与窗口时长（秒）。
type accountQuota struct {
	Used   *int64 `json:"used_units"`
	Limit  *int64 `json:"limit_units"`
	Window int64  `json:"window_seconds"`
}

// accountUsage 汇总用户的 AI 配额、媒体文件占用以及 AI 对话历史总数。
type accountUsage struct {
	Quota accountQuota `json:"ai_quota"`
	Media struct {
		Bytes int64 `json:"bytes"`
		Files int64 `json:"files"`
	} `json:"media"`
	History struct {
		Conversations int64 `json:"conversations"`
	} `json:"ai_history"`
}

// exportBookmark 表示导出数据中的单条收藏记录（帖子 ID 与创建时间）。
type exportBookmark struct {
	PostID    int64  `json:"post_id"`
	CreatedAt string `json:"created_at"`
}

// exportPost 表示导出数据中的单条发帖记录，复用 exportBookmark 的主键与时间戳并附带正文内容。
type exportPost struct {
	exportBookmark
	Content *string `json:"content"`
}

// accountExport 为用户导出的完整帖子与收藏集合。
type accountExport struct {
	Posts     []exportPost     `json:"posts"`
	Bookmarks []exportBookmark `json:"bookmarks"`
}

// accountResourceStore 抽象账号用量聚合查询与个人数据导出查询能力。
type accountResourceStore interface {
	AccountUsage(context.Context, int64) (accountUsage, error)
	AccountExport(context.Context, int64) (accountExport, error)
}

// AccountUsage 从 Oracle 查询当前用户的媒体文件数、总字节数及 AI 会话数量。
func (s OracleSessions) AccountUsage(ctx context.Context, actor int64) (accountUsage, error) {
	var usage accountUsage
	err := s.DB.QueryRowContext(ctx, accountResourceSQL["usage"], sql.Named("user_id", actor)).
		Scan(&usage.Media.Files, &usage.Media.Bytes, &usage.History.Conversations)
	return usage, err
}

// AccountExport 顺序读取当前用户的全部可导出帖子与收藏记录，返回非 nil 切片以保证 JSON 序列化为 [] 而非 null。
func (s OracleSessions) AccountExport(ctx context.Context, actor int64) (accountExport, error) {
	data := accountExport{Posts: []exportPost{}, Bookmarks: []exportBookmark{}}
	bind := sql.Named("user_id", actor)
	err := readAccountRows(ctx, s.DB, accountResourceSQL["posts"], bind, func(rows *sql.Rows) error {
		var post exportPost
		if err := rows.Scan(&post.PostID, &post.Content, &post.CreatedAt); err != nil {
			return err
		}
		data.Posts = append(data.Posts, post)
		return nil
	})
	if err != nil {
		return accountExport{}, err
	}
	err = readAccountRows(ctx, s.DB, accountResourceSQL["bookmarks"], bind, func(rows *sql.Rows) error {
		var bookmark exportBookmark
		if err := rows.Scan(&bookmark.PostID, &bookmark.CreatedAt); err != nil {
			return err
		}
		data.Bookmarks = append(data.Bookmarks, bookmark)
		return nil
	})
	return data, err
}

// readAccountRows 执行按 user_id 绑定的只读查询，通过回调逐行扫描并确保结果集正确关闭和检查迭代错误。
func readAccountRows(ctx context.Context, db *sql.DB, query string, actor sql.NamedArg, scan func(*sql.Rows) error) error {
	rows, err := db.QueryContext(ctx, query, actor)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := scan(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// readQuotaUnits 以 2 秒短超时从 Redis 读取指定 scope 的已用 AI 配额；
// 键不存在视为已用 0，Redis 异常或数值越界时返回 nil 以触发前端降级展示而非阻塞用量接口。
func (l *RedisAIModelQuota) readQuotaUnits(ctx context.Context, scope string) *int64 {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	units, err := l.client.Get(ctx, aiQuotaContract.KeyPrefix+":"+scope).Int64()
	if err == redis.Nil {
		units = 0
	} else if err != nil || units < 0 || units > aiQuotaContract.MaxLimit {
		return nil
	}
	return &units
}

// markdown 将导出的帖子与收藏渲染为 Markdown 文本；
// 帖子正文统一规范换行符并按 4 空格缩进代码块输出，避免用户正文中的标题或语法破坏文档结构。
func (e accountExport) markdown() string {
	var out strings.Builder
	out.WriteString("# NekoTribe account export\n\n## Posts\n\n")
	for _, post := range e.Posts {
		fmt.Fprintf(&out, "### Post %d\n\n%s\n\n", post.PostID, post.CreatedAt)
		if post.Content != nil && *post.Content != "" {
			content := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(*post.Content)
			fmt.Fprintf(&out, "    %s\n\n", strings.ReplaceAll(content, "\n", "\n    "))
		}
	}
	out.WriteString("## Bookmarks\n\n")
	for _, bookmark := range e.Bookmarks {
		fmt.Fprintf(&out, "- Post %d · %s\n", bookmark.PostID, bookmark.CreatedAt)
	}
	return out.String()
}

// handleAccountResources 路由并处理 /api/v2/users/me/usage 与 /api/v2/users/me/export 的 GET 请求，返回是否命中路由。
func handleAccountResources(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, limiter AIModelQuotaLimiter) bool {
	const usagePath = "/api/v2/users/me/usage"
	const exportPath = "/api/v2/users/me/export"
	path := r.URL.EscapedPath()
	if r.Method != http.MethodGet || (path != usagePath && path != exportPath) {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	format := "json"
	if values, found := r.URL.Query()["format"]; path == exportPath && found {
		if len(values) != 1 || (values[0] != "json" && values[0] != "markdown") {
			respond(w, 400, 40001, "format 参数错误", nil)
			return true
		}
		format = values[0]
	}
	store, ok := repository.(accountResourceStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if path == usagePath {
		usage, err := store.AccountUsage(r.Context(), actor)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		// 合并数据库统计与实时 AI 配额窗口：若运行期接入了 Redis 配额器，则同步其真实限额与当前分钟已用值。
		usage.Quota.Window = aiQuotaContract.WindowMilliseconds / 1000
		limit := aiQuotaLimit(os.LookupEnv, "AI_QUOTA_ACTOR_PER_MINUTE", aiQuotaContract.ActorLimit)
		if quota, ok := limiter.(*RedisAIModelQuota); ok {
			limit = quota.actorLimit
			usage.Quota.Used = quota.readQuotaUnits(r.Context(), "actor:"+strconv.FormatInt(actor, 10))
		}
		if limit > 0 {
			usage.Quota.Limit = &limit
		}
		respond(w, 200, 200, "success", usage)
		return true
	}
	data, err := store.AccountExport(r.Context(), actor)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	// 根据 format 查询参数设置附件下载响应头并输出 Markdown 或 JSON 数据。
	if format == "markdown" {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="nekotribe-account.md"`)
		_, _ = io.WriteString(w, data.markdown())
	} else {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="nekotribe-account.json"`)
		_ = json.NewEncoder(w).Encode(data)
	}
	return true
}
