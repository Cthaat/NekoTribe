// 本文件实现帖子列表的 HTTP 入口、多维度筛选/排序 SQL 动态拼接、个性化推荐反馈集成及帖子详情水合。
// 支持全部、热门、我的、收藏（含收藏夹过滤）、点赞、指定用户、标签、回复与转发等多种列表模式，
// 所有查询均通过数据库函数 fn_can_view_post 统一实施可见性隔离。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// PostListQuery 汇总帖子列表的分页、模式、时间线、排序、搜索词及目标过滤条件。
type PostListQuery struct {
	Page                                    SessionPage
	Mode, Timeline, Sort, Search, TagSearch string
	TargetID, BookmarkCollection            int64
	TagName                                 string
}

// postListStore 定义可见帖子分页列表的仓储查询接口。
type postListStore interface {
	ListVisiblePosts(context.Context, *int64, PostListQuery) ([]PostDetail, int64, error)
}

// listQueryString 读取查询参数中唯一出现的键值，缺失或重复传参时回退到默认值。
func listQueryString(values url.Values, key, fallback string) string {
	if len(values[key]) != 1 {
		return fallback
	}
	return values[key][0]
}

// parsePostListQuery 解析列表查询参数，对搜索关键词执行语言无关小写转换与 JS 空白裁剪，
// 同时推导去掉前导 '#' 的标签搜索词以兼容 "#tag" 搜索习惯。
func parsePostListQuery(raw string) PostListQuery {
	values := parseSessionQuery(raw)
	search := cases.Lower(language.Und).String(strings.TrimFunc(listQueryString(values, "q", ""), jsTrimSpace))
	tag := strings.TrimFunc(strings.TrimLeft(search, "#"), jsTrimSpace)
	if tag == "" {
		tag = search
	}
	return PostListQuery{Page: sessionPagination(values), Timeline: listQueryString(values, "timeline", "home"), Sort: listQueryString(values, "sort", "newest"), Search: search, TagSearch: tag}
}

// listPosts 处理各类帖子列表 GET 请求：
// 1. 收藏夹筛选模式下接管错误响应格式；
// 2. 区分匿名可访问模式（all/trending）与需认证模式，有 token 时强制校验并刷新会话活跃度；
// 3. 校验 collection_id、路径目标参数与登录态时间线要求；
// 4. 拉取基础分页记录后逐条调用 hydratePost 补全媒体、投票、Markdown 等关联信息。
func listPosts(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, mode, rawTarget string) {
	var collectionFilter []string
	// 启用收藏夹特性且请求携带 collection_id 时，使用专用响应写入器保持收藏夹错误码格式一致。
	if mode == "bookmarks" && config.bookmarkCollections {
		if values, present := parseSessionQuery(r.URL.RawQuery)["collection_id"]; present {
			w = bookmarkJSONWriter{w, r.URL.EscapedPath()}
			collectionFilter = values
		}
	}
	token := accessToken(r)
	var viewer *int64
	// 除公共广场（all）与热门（trending）外，其余列表均要求已登录身份。
	if token == "" && mode != "all" && mode != "trending" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	if token != "" {
		claims, err := codec.Verify(token, auth.Access)
		if err != nil {
			respond(w, 401, 40101, "Token无效或已过期", nil)
			return
		}
		if count, err := repository.Touch(r.Context(), claims); err != nil || count != 1 {
			respond(w, 401, 40101, "Token无效或已过期", nil)
			return
		}
		viewer = &claims.UserID
	}
	query := parsePostListQuery(r.URL.RawQuery)
	query.Mode = mode
	if collectionFilter != nil {
		if len(collectionFilter) != 1 {
			respond(w, 400, 40001, "收藏夹筛选参数错误", nil)
			return
		}
		// 约定 -1 表示筛选未归类到任何收藏夹的书签，正数表示具体收藏夹 ID。
		if collectionFilter[0] == "unassigned" {
			query.BookmarkCollection = -1
		} else {
			id, ok := bookmarkID(collectionFilter[0])
			if !ok {
				respond(w, 400, 40001, "收藏夹筛选参数错误", nil)
				return
			}
			query.BookmarkCollection = id
		}
	}
	if rawTarget != "" {
		target, err := url.PathUnescape(rawTarget)
		if err != nil || !utf8.ValidString(target) || target == "" {
			respond(w, 400, 40001, "id 参数错误", nil)
			return
		}
		if mode == "tag" {
			query.TagName = target
		} else {
			// 目标 ID 限制在 JS 安全整数上限（2^53 - 1）以内，与前端交互契约保持一致。
			id, err := strconv.ParseInt(target, 10, 64)
			if err != nil || !publicID.MatchString(target) || id > 9007199254740991 {
				respond(w, 400, 40001, "id 参数错误", nil)
				return
			}
			query.TargetID = id
		}
	}
	if mode == "trending" {
		query.Sort = "popular"
	}
	// 关注流与 @提及流必须绑定具体登录用户，禁止匿名访问。
	if viewer == nil && (query.Timeline == "following" || query.Timeline == "mentions") {
		respond(w, 401, 40101, "未认证或 token 无效", nil)
		return
	}
	list, ok := repository.(postListStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	rows, total, err := list.ListVisiblePosts(r.Context(), viewer, query)
	if err != nil && query.BookmarkCollection != 0 {
		bookmarkRouteError(w, err)
		return
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	items := make([]PostDetail, 0, len(rows))
	if len(rows) > 0 {
		detail, ok := repository.(postDetailStore)
		if !ok {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		for _, row := range rows {
			post, failure := hydratePost(r.Context(), detail, viewer, row, config.Storage)
			if failure != nil {
				respond(w, failure.status, failure.status*100+1, failure.message, nil)
				return
			}
			items = append(items, post)
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Code    int          `json:"code"`
		Message string       `json:"message"`
		Data    []PostDetail `json:"data"`
		Meta    any          `json:"meta"`
	}{200, "success", items, map[string]any{"page": query.Page.Page, "page_size": query.Page.PageSize, "total": total, "has_next": query.Page.End < float64(total)}})
}

// postListSQL 根据列表模式、时间线、搜索条件、排序策略与个性化推荐开关动态拼装总数 SQL 与分页查询 SQL。
// 返回值依次为：count SQL、list SQL、count 绑定参数、list 绑定参数（附加分页起止行）。
func postListSQL(viewer *int64, query PostListQuery, personalize bool) (string, string, []any, []any) {
	where := " WHERE fn_can_view_post(:viewer_id,v.post_id)=1"
	args := []any{sql.Named("viewer_id", nullableViewer(viewer))}
	switch query.Mode {
	case "me":
		where += " AND v.author_id=:viewer_id"
	case "bookmarks":
		where += " AND EXISTS (SELECT 1 FROM n_post_bookmarks b WHERE b.post_id=v.post_id AND b.user_id=:viewer_id)"
		switch {
		case query.BookmarkCollection > 0:
			where += " AND EXISTS (" + bookmarkMembershipSQL + " AND i.collection_id=:collection_id)"
			args = append(args, sql.Named("collection_id", query.BookmarkCollection))
		case query.BookmarkCollection == -1:
			where += " AND NOT EXISTS (" + bookmarkMembershipSQL + ")"
		}
	case "likes":
		where += " AND EXISTS (SELECT 1 FROM n_post_likes l WHERE l.post_id=v.post_id AND l.user_id=:viewer_id)"
	case "user":
		where += " AND v.author_id=:author_id"
		args = append(args, sql.Named("author_id", query.TargetID))
	case "tag":
		where += " AND EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_tags t ON t.tag_id=pt.tag_id WHERE pt.post_id=v.post_id AND t.name_lower=LOWER(:tag_name))"
		args = append(args, sql.Named("tag_name", query.TagName))
	case "replies":
		where += " AND v.reply_to_post_id=:target_post_id"
		args = append(args, sql.Named("target_post_id", query.TargetID))
	case "retweets":
		where += " AND v.repost_of_post_id=:target_post_id"
		args = append(args, sql.Named("target_post_id", query.TargetID))
	}
	switch query.Timeline {
	case "following":
		where += " AND EXISTS (SELECT 1 FROM n_user_follows f WHERE f.follower_id=:viewer_id AND f.following_id=v.author_id AND f.status='active')"
	case "mentions":
		where += " AND EXISTS (SELECT 1 FROM n_post_mentions pm WHERE pm.post_id=v.post_id AND pm.mentioned_user_id=:viewer_id)"
	}
	if query.Search != "" {
		where += " AND (LOWER(DBMS_LOB.SUBSTR(v.content,4000,1)) LIKE :q OR LOWER(NVL(v.location,'')) LIKE :q OR EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_tags t ON t.tag_id=pt.tag_id WHERE pt.post_id=v.post_id AND t.name_lower LIKE :tag_q))"
		args = append(args, sql.Named("q", "%"+query.Search+"%"), sql.Named("tag_q", "%"+query.TagSearch+"%"))
	}
	order := "v.created_at DESC"
	if query.Sort == "oldest" {
		order = "v.created_at ASC"
	} else if query.Sort == "popular" {
		order = "v.engagement_score DESC,v.created_at DESC"
	}
	// “我的点赞”列表在非热门排序下按点赞动作时间排序，而非按帖子发布时间排序。
	if query.Mode == "likes" && query.Sort != "popular" {
		direction := "DESC"
		if query.Sort == "oldest" {
			direction = "ASC"
		}
		order = "(SELECT MAX(l.created_at) FROM n_post_likes l WHERE l.post_id=v.post_id AND l.user_id=:viewer_id) " + direction
	}
	// 无搜索词的推荐广场启用契约定义的推荐排序公式，登录态叠加个性化推荐分。
	recommended := query.Mode == "all" && query.Timeline == "recommended" && query.Search == ""
	if recommended {
		order = homeFeed.RecommendationRecency
		if viewer != nil {
			order = "(" + homeFeed.RecommendationScore + ") DESC, " + order
		}
	}
	// 推荐反馈表就绪时注入“不感兴趣”过滤条件及负反馈降权排序前缀。
	if personalize {
		where += " " + recommendationFeedbackSQL.FeedFilter
		order = recommendationFeedbackSQL.FeedOrder + ", " + order
	}
	// 收藏夹分页附加 post_id 作为确定性次序兜底，防止同时间戳翻页抖动。
	if query.BookmarkCollection != 0 {
		order += ",v.post_id ASC"
	}
	// 复用 postDetailSQL 的投影列清单，保证扫描列顺序与单帖详情完全一致。
	const separator = " FROM v_post_feed_item v WHERE "
	columns, _, found := strings.Cut(postDetailSQL, separator)
	if !found {
		panic("invalid post detail SQL")
	}
	count := "SELECT COUNT(*) FROM v_post_feed_item v" + where
	rows := "SELECT * FROM (" + columns + ",ROW_NUMBER() OVER (ORDER BY " + order + ") AS rn FROM v_post_feed_item v" + where + ") WHERE rn BETWEEN :start_row AND :end_row"
	// 推荐流与收藏夹筛选在外层显式按 rn 排序，防止 Oracle 执行计划打乱分页顺序。
	if recommended || query.BookmarkCollection != 0 {
		rows += " ORDER BY rn"
	}
	rowArgs := append(append([]any{}, args...), sql.Named("start_row", query.Page.Start), sql.Named("end_row", query.Page.End))
	return count, rows, args, rowArgs
}

// ListVisiblePosts 决策是否启用推荐负反馈个性化以及是否走收藏夹专用查询通道，再读取可见帖子列表。
func (s OracleSessions) ListVisiblePosts(ctx context.Context, viewer *int64, query PostListQuery) ([]PostDetail, int64, error) {
	var personalize bool
	// 仅在登录态浏览无搜索词的全量或热门信息流（非关注/提及）时尝试启用推荐负反馈过滤。
	if viewer != nil && (query.Mode == "all" || query.Mode == "trending") &&
		query.Search == "" && query.Timeline != "mentions" && query.Timeline != "following" {
		var err error
		personalize, err = feedbackSchemaReady(ctx, s.DB)
		if err != nil {
			return nil, 0, errSessionStore
		}
	}
	if query.BookmarkCollection != 0 {
		return s.filteredBookmarks(ctx, viewer, query)
	}
	return readPostList(ctx, s.DB, viewer, query, personalize)
}

// postListQueryer 抽象帖子列表读取所需的最小查询接口，兼容 *sql.DB 与 *sql.Conn。
type postListQueryer interface {
	schemaQueryer
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// readPostList 执行总数查询与分页结果扫描，剥离内部 rn 排名列并将异常映射为收藏夹/会话存储错误。
func readPostList(ctx context.Context, db postListQueryer, viewer *int64, query PostListQuery, personalize bool) ([]PostDetail, int64, error) {
	countSQL, listSQL, countArgs, listArgs := postListSQL(viewer, query, personalize)
	var total int64
	if err := db.QueryRowContext(ctx, countSQL, countArgs...).Scan(&total); err != nil {
		return nil, 0, bookmarkListError(query, err)
	}
	rows, err := db.QueryContext(ctx, listSQL, listArgs...)
	if err != nil {
		return nil, 0, bookmarkListError(query, err)
	}
	items := []PostDetail{}
	for rows.Next() {
		// ROW_NUMBER is deliberately not exposed in the returned object.
		var rank any
		item, _, err := scanPostWithExtra(rows, viewer, &rank)
		if err != nil {
			_ = rows.Close()
			return nil, 0, errSessionStore
		}
		items = append(items, item)
	}
	readErr := rows.Err()
	closeErr := rows.Close()
	if err := errors.Join(readErr, closeErr); err != nil {
		return nil, 0, bookmarkListError(query, err)
	}
	return items, total, nil
}
