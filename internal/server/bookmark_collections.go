// bookmark_collections.go 实现书签收藏夹管理与帖子归类接口的 HTTP 路由层：
// 覆盖 `/api/v2/users/me/bookmark-collections`（查询/新建/修改/删除）以及
// `/api/v2/posts/{post_id}/bookmark-collections/{collection_id}`（加入/移出收藏夹），
// 负责路径 ID 与 JSON 补丁字段校验、鉴权与仓储错误到 HTTP 状态码的映射。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// 收藏夹集合根路径及仓储层共享的领域哨兵错误。
const bookmarkCollectionsPath = "/api/v2/users/me/bookmark-collections"

var errBookmarkMissing = errors.New("bookmark collection or post unavailable")
var errBookmarkConflict = errors.New("bookmark collection name or limit conflict")

// bookmarkCollection 表示返回给客户端的书签收藏夹视图，支持按需携带单帖收录探测字段 ContainsPost。
type bookmarkCollection struct {
	ID           int64   `json:"collection_id"`
	Name         string  `json:"name"`
	Description  *string `json:"description"`
	Icon         string  `json:"icon_key"`
	SortOrder    int64   `json:"sort_order"`
	ItemCount    int64   `json:"item_count"`
	ContainsPost *bool   `json:"contains_post,omitempty"`
	CreatedAt    string  `json:"created_at"`
	UpdatedAt    string  `json:"updated_at"`
}

// bookmarkCollectionStore 定义书签收藏夹路由依赖的持久化操作接口。
type bookmarkCollectionStore interface {
	ListBookmarkCollections(context.Context, int64, int64) ([]bookmarkCollection, error)
	WriteBookmarkCollection(context.Context, int64, int64, map[string]any, bool) (*bookmarkCollection, error)
	SetBookmarkCollectionItem(context.Context, int64, int64, int64, bool) error
}

// bookmarkID 校验字符串为合法 publicID 且不超过 JS 最大安全整数（2^53-1）。
func bookmarkID(raw string) (int64, bool) {
	value, err := strconv.ParseInt(raw, 10, 64)
	return value, err == nil && publicID.MatchString(raw) && value <= 9007199254740991
}

// parseBookmarkPatch 解析并严格校验新建/更新收藏夹的 JSON 请求体：
// 仅接受 name、description、icon_key、sort_order 四个字段；
// create=true 时必须包含非空 name，description 为 null 或空白字符串时归一化为 nil（清空）。
func parseBookmarkPatch(raw []byte, create bool) (map[string]any, bool) {
	var fields map[string]json.RawMessage
	if !utf8.Valid(raw) || json.Unmarshal(raw, &fields) != nil || len(fields) == 0 {
		return nil, false
	}
	patch := make(map[string]any, len(fields))
	for key, field := range fields {
		if key == "sort_order" {
			var order *int64
			if json.Unmarshal(field, &order) != nil || order == nil || *order < -100000 || *order > 100000 {
				return nil, false
			}
			patch[key] = *order
			continue
		}
		var value *string
		if json.Unmarshal(field, &value) != nil {
			return nil, false
		}
		// 仅 description 允许显式传入 null 清空。
		if value == nil {
			if key != "description" {
				return nil, false
			}
			patch[key] = nil
			continue
		}
		text := strings.TrimFunc(*value, jsTrimSpace)
		switch key {
		case "name":
			// 名称须为 1..40 个可见字符，拒绝 ASCII 控制字符与 DEL。
			if text == "" || utf8.RuneCountInString(text) > 40 || strings.ContainsFunc(text, func(r rune) bool { return r < 32 || r == 127 }) {
				return nil, false
			}
		case "description":
			if utf8.RuneCountInString(text) > 160 {
				return nil, false
			}
			if text == "" {
				patch[key] = nil
				continue
			}
		case "icon_key":
			// 图标键必须命中前端支持的固定枚举白名单且不允许前后空白。
			switch *value {
			case "bookmark", "sparkles", "code", "book", "heart", "folder":
				text = *value
			default:
				return nil, false
			}
		default:
			return nil, false
		}
		patch[key] = text
	}
	if _, ok := patch["name"]; create && !ok {
		return nil, false
	}
	return patch, true
}

// bookmarkRouteError 将收藏夹仓储错误映射为统一的 HTTP 状态码与业务错误码。
func bookmarkRouteError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errBookmarkSchema):
		respond(w, 503, 50301, "收藏夹暂不可用", nil)
	case errors.Is(err, errBookmarkMissing):
		respond(w, 404, 40401, "收藏夹或帖子不存在", nil)
	case errors.Is(err, errBookmarkConflict):
		respond(w, 409, 40901, "收藏夹重名或数量已达上限", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
}

// bookmarkCollectionsRoute 统一匹配收藏夹 CRUD 路由及帖子归入/移出收藏夹路由，返回 true 表示已处理该请求。
func bookmarkCollectionsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) bool {
	path := r.URL.EscapedPath()
	collection, nested := strings.CutPrefix(path, bookmarkCollectionsPath+"/")
	parts := strings.Split(path, "/")
	// 匹配 PUT/DELETE `/api/v2/posts/{post_id}/bookmark-collections/{collection_id}`。
	item := len(parts) == 7 && parts[1] == "api" && parts[2] == "v2" && parts[3] == "posts" &&
		parts[5] == "bookmark-collections" && (r.Method == http.MethodPut || r.Method == http.MethodDelete)
	// 匹配 GET/POST `/api/v2/users/me/bookmark-collections` 或 PATCH/DELETE 单收藏夹路径。
	collectionRoute := path == bookmarkCollectionsPath && (r.Method == http.MethodGet || r.Method == http.MethodPost) ||
		nested && collection != "" && !strings.Contains(collection, "/") && (r.Method == http.MethodPatch || r.Method == http.MethodDelete)
	if !item && !collectionRoute {
		return false
	}
	// 使用专用 JSON 错误包装器，使后续鉴权失败与业务错误均输出兼容前端的错误信封。
	w = bookmarkJSONWriter{w, path}
	owner, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	store, ok := repo.(bookmarkCollectionStore)
	if !ok {
		bookmarkRouteError(w, errBookmarkSchema)
		return true
	}
	if item {
		collection = parts[6]
	}
	var id int64
	if nested || item {
		raw, err := url.PathUnescape(collection)
		id, ok = bookmarkID(raw)
		if err != nil || !ok {
			respond(w, 400, 40001, "收藏夹 ID 参数错误", nil)
			return true
		}
	}
	switch {
	case item:
		raw, decodeErr := url.PathUnescape(parts[4])
		post, valid := bookmarkID(raw)
		if decodeErr != nil || !valid {
			respond(w, 400, 40001, "帖子 ID 参数错误", nil)
			return true
		}
		assign := r.Method == http.MethodPut
		if err := store.SetBookmarkCollectionItem(r.Context(), owner, id, post, assign); err != nil {
			bookmarkRouteError(w, err)
			return true
		}
		data := map[string]any{"post_id": post, "collection_id": id, "in_collection": assign}
		if assign {
			data["is_bookmarked"] = true
		}
		respond(w, 200, 200, "success", data)
	case r.Method == http.MethodGet:
		// 可选查询参数 post_id 用于在列表响应中标记各收藏夹是否已收录该帖子。
		var probe int64
		if values, found := parseSessionQuery(r.URL.RawQuery)["post_id"]; found {
			if len(values) == 1 {
				probe, ok = bookmarkID(values[0])
			} else {
				ok = false
			}
			if !ok {
				respond(w, 400, 40001, "帖子 ID 参数错误", nil)
				return true
			}
		}
		result, err := store.ListBookmarkCollections(r.Context(), owner, probe)
		if err != nil {
			bookmarkRouteError(w, err)
			return true
		}
		respond(w, 200, 200, "success", result)
	default:
		var patch map[string]any
		remove := r.Method == http.MethodDelete
		if !remove {
			// 限制收藏夹创建/更新请求体不超过 4KB（多读 1 字节用于精确判超限）。
			const limit = 4096
			raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
			patch, ok = parseBookmarkPatch(raw, id == 0)
			if err != nil || len(raw) > limit || !ok {
				respond(w, 400, 40001, "收藏夹参数错误", nil)
				return true
			}
		}
		result, err := store.WriteBookmarkCollection(r.Context(), owner, id, patch, remove)
		if err != nil {
			bookmarkRouteError(w, err)
			return true
		}
		respond(w, 200, 200, "success", result)
	}
	return true
}
