// content_analytics.go 负责帖子统计、用户内容总览统计与用户每日互动趋势的查询仓储及 HTTP 处理。
// 核心流程：启动时解析契约 SQL -> 鉴权与目标 ID 校验 -> 按统计维度读取 Oracle 汇总数据并映射权限/缺失错误。
// 关键不变量：帖子统计仅对作者本人开放（非作者返回 422）；每日趋势仅允许本人查询且天数窗口限制在 [7, 90] 天。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// contentAnalyticsSQL 在包初始化阶段从嵌入契约加载三类内容统计 SQL，契约异常时立即终止启动。
var contentAnalyticsSQL = func() struct{ Post, Summary, Daily string } {
	var spec struct{ Post, Summary, Daily string }
	if err := json.Unmarshal(contracts.ContentAnalyticsSQL, &spec); err != nil {
		panic("invalid content analytics SQL")
	}
	return spec
}()

// errAnalyticsNotOwner 表示当前查看者不是目标帖子的作者，无权读取该帖统计指标。
var errAnalyticsNotOwner = errors.New("post analytics requires ownership")

// postAnalytics 表示单篇帖子的曝光与互动统计响应结构。
type postAnalytics struct {
	PostID          int64   `json:"post_id"`
	ViewsCount      int64   `json:"views_count"`
	LikesCount      int64   `json:"likes_count"`
	CommentsCount   int64   `json:"comments_count"`
	RepliesCount    int64   `json:"replies_count"`
	RetweetsCount   int64   `json:"retweets_count"`
	EngagementScore float64 `json:"engagement_score"`
	LikeRate        float64 `json:"like_rate"`
}

// userAnalytics 表示用户维度的历史发文量与获赞/互动综合统计响应结构。
type userAnalytics struct {
	UserID             int64   `json:"user_id"`
	TotalPosts         int64   `json:"total_posts"`
	PostsThisWeek      int64   `json:"posts_this_week"`
	PostsThisMonth     int64   `json:"posts_this_month"`
	TotalLikesReceived int64   `json:"total_likes_received"`
	AvgLikesPerPost    float64 `json:"avg_likes_per_post"`
	TotalLikesGiven    int64   `json:"total_likes_given"`
	TotalCommentsMade  int64   `json:"total_comments_made"`
	EngagementScore    float64 `json:"engagement_score"`
}

// dailyAnalytics 表示用户单日发文与互动指标的时间序列数据点。
type dailyAnalytics struct {
	Day              string `json:"day"`
	PostsCount       int64  `json:"posts_count"`
	LikesReceived    int64  `json:"likes_received"`
	CommentsReceived int64  `json:"comments_received"`
	RetweetsReceived int64  `json:"retweets_received"`
	LikesGiven       int64  `json:"likes_given"`
	CommentsMade     int64  `json:"comments_made"`
	EngagementScore  int64  `json:"engagement_score"`
}

// contentAnalyticsStore 定义三类内容统计查询的仓储接口。
type contentAnalyticsStore interface {
	ReadPostAnalytics(context.Context, int64, int64) (postAnalytics, error)
	ReadUserAnalytics(context.Context, int64, int64) (userAnalytics, error)
	ReadDailyAnalytics(context.Context, int64, int64) ([]dailyAnalytics, error)
}

// ReadPostAnalytics 查询指定帖子的互动指标，并强制验证查看者为帖子作者且统计行存在。
func (s OracleSessions) ReadPostAnalytics(ctx context.Context, viewer, id int64) (postAnalytics, error) {
	var value postAnalytics
	var owner int64
	var statsID sql.NullInt64
	err := s.DB.QueryRowContext(ctx, contentAnalyticsSQL.Post, sql.Named("target_id", id), sql.Named("viewer_id", viewer)).
		Scan(&value.PostID, &owner, &statsID, &value.ViewsCount, &value.LikesCount, &value.CommentsCount,
			&value.RepliesCount, &value.RetweetsCount, &value.EngagementScore, &value.LikeRate)
	if err != nil {
		return postAnalytics{}, err
	}
	// 先校验作者归属，避免对他人帖子返回 404/统计缺失细节。
	if owner != 1 {
		return postAnalytics{}, errAnalyticsNotOwner
	}
	// 帖子存在但尚无对应统计行时，转换为 sql.ErrNoRows 由上层按不存在处理。
	if !statsID.Valid {
		return postAnalytics{}, sql.ErrNoRows
	}
	return value, nil
}

// ReadUserAnalytics 读取目标用户的内容汇总统计，SQL 内部结合 viewer_id 执行可见性过滤。
func (s OracleSessions) ReadUserAnalytics(ctx context.Context, viewer, id int64) (userAnalytics, error) {
	var value userAnalytics
	err := s.DB.QueryRowContext(ctx, contentAnalyticsSQL.Summary, sql.Named("target_id", id), sql.Named("viewer_id", viewer)).
		Scan(&value.UserID, &value.TotalPosts, &value.PostsThisWeek, &value.PostsThisMonth, &value.TotalLikesReceived,
			&value.AvgLikesPerPost, &value.TotalLikesGiven, &value.TotalCommentsMade, &value.EngagementScore)
	return value, err
}

// ReadDailyAnalytics 查询当前登录用户近 days 天的每日互动趋势；无任何记录时返回 sql.ErrNoRows。
func (s OracleSessions) ReadDailyAnalytics(ctx context.Context, viewer, days int64) ([]dailyAnalytics, error) {
	rows, err := s.DB.QueryContext(ctx, contentAnalyticsSQL.Daily,
		sql.Named("target_id", viewer), sql.Named("viewer_id", viewer), sql.Named("days", days))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var values []dailyAnalytics
	for rows.Next() {
		var row dailyAnalytics
		if err := rows.Scan(&row.Day, &row.PostsCount, &row.LikesReceived, &row.CommentsReceived, &row.RetweetsReceived,
			&row.LikesGiven, &row.CommentsMade, &row.EngagementScore); err != nil {
			return nil, err
		}
		values = append(values, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// 契约查询若未命中有效用户行会返回空集，此处统一映射为 sql.ErrNoRows 以触发 404。
	if len(values) == 0 {
		return nil, sql.ErrNoRows
	}
	return values, nil
}

// analyticsKind 区分内容统计统一处理入口对应的三种查询维度。
type analyticsKind int

const (
	postAnalyticsKind analyticsKind = iota
	userAnalyticsKind
	dailyAnalyticsKind
)

// getContentAnalytics 统一处理单帖、用户总览与每日趋势三类统计请求，并负责参数边界与错误码映射。
func getContentAnalytics(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, raw string, kind analyticsKind) {
	viewer, id, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	// 每日趋势数据仅限本人访问；对他人 ID 直接返回 404 避免暴露账号信息。
	if kind == dailyAnalyticsKind && viewer != id {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	store, ok := repository.(contentAnalyticsStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	ctx := r.Context()
	var data any
	var err error
	message := "success"
	missing := "用户不存在"
	switch kind {
	case postAnalyticsKind:
		missing = "帖子不存在"
		data, err = store.ReadPostAnalytics(ctx, viewer, id)
	case userAnalyticsKind:
		data, err = store.ReadUserAnalytics(ctx, viewer, id)
	case dailyAnalyticsKind:
		message = "user daily analytics"
		// 统计窗口天数默认 14 天，并强制钳位在 7~90 天范围内防止大范围扫描。
		days := int64(math.Min(90, math.Max(7, sessionQueryNumber(parseSessionQuery(r.URL.RawQuery), "days", 14))))
		data, err = store.ReadDailyAnalytics(ctx, viewer, days)
	}
	// 统一将仓储错误翻译为客户端可消费的业务状态码与提示文案。
	switch {
	case errors.Is(err, errAnalyticsNotOwner):
		respond(w, 422, 42201, "只能查看自己帖子的统计", nil)
	case errors.Is(err, sql.ErrNoRows):
		respond(w, 404, 40401, missing, nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, message, data)
	}
}
