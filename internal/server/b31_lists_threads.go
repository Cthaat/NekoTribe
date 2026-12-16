// b31_lists_threads.go 实现 B3.1 帖子串联（Threads）与用户列表（Lists）的内存状态管理与 HTTP 路由：
// 提供串联批量发布、基于可见性与双向屏蔽过滤的串联拉取、列表 CRUD、成员管理及列表时间线聚合，
// 并同时持有 b31_async_exports.go 共用的内存状态容器 b31SocialState。
package server

import (
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// B3.1 帖子串联与自定义列表的容量上限约束常量。
const (
	b31MaxThreadPosts    = 25
	b31MaxListsPerUser   = 20
	b31MaxMembersPerList = 200
)

// b31ThreadPost 表示串联中的单条帖子记录，通过 ThreadID 与从 1 开始的 ThreadPosition 串联顺序。
type b31ThreadPost struct {
	ID             int64  `json:"id"`
	AuthorID       int64  `json:"authorId"`
	ThreadID       int64  `json:"threadId"`
	ThreadPosition int    `json:"threadPosition"`
	Content        string `json:"content"`
	Visibility     string `json:"visibility"`
	CreatedAt      string `json:"createdAt"`
}

// b31UserList 表示用户自定义的关注列表；成员集合仅存内部 map，对外序列化时转换为 MemberCount。
type b31UserList struct {
	ID          int64  `json:"id"`
	OwnerID     int64  `json:"ownerId"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Visibility  string `json:"visibility"`
	MemberCount int    `json:"memberCount"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
	members     map[int64]bool
}

// b31SocialState 是 B3.1 社交扩展功能（串联、列表、屏蔽关系、导出任务）的并发安全内存存储。
type b31SocialState struct {
	mu           sync.Mutex
	nextPostID   int64
	nextThreadID int64
	nextListID   int64
	posts        map[int64]*b31ThreadPost
	lists        map[int64]*b31UserList
	blockedPairs map[string]bool
	exports      map[string]*b31ExportJob
}

// newB31SocialState 初始化自增 ID 从 1 起步的 B3.1 社交内存状态容器。
func newB31SocialState() *b31SocialState {
	return &b31SocialState{
		nextPostID:   1,
		nextThreadID: 1,
		nextListID:   1,
		posts:        make(map[int64]*b31ThreadPost),
		lists:        make(map[int64]*b31UserList),
		blockedPairs: make(map[string]bool),
		exports:      make(map[string]*b31ExportJob),
	}
}

// isBlockedPair 判断用户 a 与 b 之间是否存在任意方向的屏蔽关系（双向生效）。
func (s *b31SocialState) isBlockedPair(a, b int64) bool {
	return s.blockedPairs[fmt.Sprintf("%d:%d", a, b)] || s.blockedPairs[fmt.Sprintf("%d:%d", b, a)]
}

// b31ParsePositiveID 解析不允许前导零的十进制正整数路径 ID。
func b31ParsePositiveID(raw string) (int64, bool) {
	if raw == "" || strings.HasPrefix(raw, "0") {
		return 0, false
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	return v, err == nil && v > 0
}

// b31SummarizeList 生成用于 API 返回的列表摘要副本，计算当前成员数并隐藏内部 members 映射。
func b31SummarizeList(l *b31UserList) b31UserList {
	out := *l
	out.MemberCount = len(l.members)
	out.members = nil
	return out
}

// handleListsThreadsRoute 分发帖子串联与列表集合路由，并将单列表及子资源路径转交 handleListItemRoute。
func (s *b31SocialState) handleListsThreadsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	if !b31Enabled() || s == nil {
		return false
	}
	p := r.URL.EscapedPath()
	switch {
	case p == "/api/v2/posts/threads" && r.Method == http.MethodPost:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		body, ok := readLoginBody(r)
		if !ok {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		rawItems, ok := body["items"].([]interface{})
		if !ok || len(rawItems) < 1 || len(rawItems) > b31MaxThreadPosts {
			respond(w, 422, 42201, "帖子串联长度须为 1-25 条", nil)
			return true
		}
		// 仅认 followers/private，其余值（含空值）统一回落为 public。
		vis, _ := body["visibility"].(string)
		if vis != "followers" && vis != "private" {
			vis = "public"
		}
		contents := make([]string, 0, len(rawItems))
		// 兼容字符串数组与含 content 字段的对象数组两种输入格式，按 Unicode 字符数限制 <=2000。
		for _, item := range rawItems {
			var text string
			switch v := item.(type) {
			case string:
				text = v
			case map[string]interface{}:
				text, _ = v["content"].(string)
			}
			if strings.TrimSpace(text) == "" || utf8.RuneCountInString(text) > 2000 {
				respond(w, 422, 42201, "串联条目内容为空或超限", nil)
				return true
			}
			contents = append(contents, text)
		}
		now := time.Now().UTC().Format(time.RFC3339Nano)
		s.mu.Lock()
		tid := s.nextThreadID
		s.nextThreadID++
		created := make([]b31ThreadPost, 0, len(contents))
		for i, text := range contents {
			pid := s.nextPostID
			s.nextPostID++
			rec := &b31ThreadPost{
				ID: pid, AuthorID: user, ThreadID: tid, ThreadPosition: i + 1,
				Content: text, Visibility: vis, CreatedAt: now,
			}
			s.posts[pid] = rec
			created = append(created, *rec)
		}
		s.mu.Unlock()
		respond(w, 200, 200, "success", map[string]interface{}{"threadId": tid, "posts": created})
		return true

	case strings.HasPrefix(p, "/api/v2/posts/") && strings.HasSuffix(p, "/thread") && r.Method == http.MethodGet:
		idStr := strings.TrimSuffix(strings.TrimPrefix(p, "/api/v2/posts/"), "/thread")
		postID, ok := b31ParsePositiveID(idStr)
		if !ok {
			return false
		}
		viewer, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		anchor, exists := s.posts[postID]
		// 锚点帖不存在、不可见或存在双向屏蔽时统一返回 404，防止探测私密串联。
		if !exists || (anchor.AuthorID != viewer && (anchor.Visibility != "public" || s.isBlockedPair(viewer, anchor.AuthorID))) {
			respond(w, 404, 40401, "帖子串联不存在", nil)
			return true
		}
		out := make([]b31ThreadPost, 0)
		for _, post := range s.posts {
			if post.ThreadID == anchor.ThreadID && (post.AuthorID == viewer || (post.Visibility == "public" && !s.isBlockedPair(viewer, post.AuthorID))) {
				out = append(out, *post)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].ThreadPosition < out[j].ThreadPosition })
		respond(w, 200, 200, "success", map[string]interface{}{"threadId": anchor.ThreadID, "posts": out})
		return true

	case p == "/api/v2/lists" && r.Method == http.MethodGet:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		out := make([]b31UserList, 0)
		for _, l := range s.lists {
			if l.OwnerID == user {
				out = append(out, b31SummarizeList(l))
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
		respond(w, 200, 200, "success", out)
		return true

	case p == "/api/v2/lists" && r.Method == http.MethodPost:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		body, ok := readLoginBody(r)
		if !ok {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		name, _ := body["name"].(string)
		name = strings.TrimSpace(name)
		if utf8.RuneCountInString(name) < 1 || utf8.RuneCountInString(name) > 64 {
			respond(w, 422, 42201, "列表名称长度须为 1-64 字符", nil)
			return true
		}
		// 列表默认可见性为 private。
		vis, _ := body["visibility"].(string)
		if vis == "" {
			vis = "private"
		}
		if vis != "public" && vis != "private" {
			respond(w, 422, 42201, "visibility 仅支持 public 或 private", nil)
			return true
		}
		desc, _ := body["description"].(string)
		desc = strings.TrimSpace(desc)
		if utf8.RuneCountInString(desc) > 256 {
			respond(w, 422, 42201, "列表简介最多 256 字符", nil)
			return true
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		count := 0
		for _, l := range s.lists {
			if l.OwnerID == user {
				count++
			}
		}
		if count >= b31MaxListsPerUser {
			respond(w, 422, 42201, "单个用户最多创建 20 个列表", nil)
			return true
		}
		now := time.Now().UTC().Format(time.RFC3339Nano)
		lid := s.nextListID
		s.nextListID++
		created := &b31UserList{
			ID: lid, OwnerID: user, Name: name, Description: desc, Visibility: vis,
			CreatedAt: now, UpdatedAt: now, members: make(map[int64]bool),
		}
		s.lists[lid] = created
		respond(w, 200, 200, "success", b31SummarizeList(created))
		return true
	}

	if strings.HasPrefix(p, "/api/v2/lists/") {
		return s.handleListItemRoute(w, r, codec, repository, p)
	}
	return false
}

// handleListItemRoute 处理单列表及其成员与时间线子路径：
// - GET/DELETE `/api/v2/lists/{id}`：详情与删除（私密列表对非拥有者返回 404）
// - POST/DELETE `/api/v2/lists/{id}/members/{uid}`：仅列表拥有者可操作，添加时校验双向屏蔽与 200 人上限
// - GET `/api/v2/lists/{id}/timeline`：按帖子 ID 倒序聚合列表成员公开或本人帖子，并过滤双向屏蔽关系。
func (s *b31SocialState) handleListItemRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, p string) bool {
	rest := strings.TrimPrefix(p, "/api/v2/lists/")
	parts := strings.Split(rest, "/")
	listID, ok := b31ParsePositiveID(parts[0])
	if !ok {
		return false
	}
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, exists := s.lists[listID]

	switch {
	case len(parts) == 1 && r.Method == http.MethodGet:
		if !exists || (list.Visibility == "private" && list.OwnerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		respond(w, 200, 200, "success", b31SummarizeList(list))
		return true
	case len(parts) == 1 && r.Method == http.MethodDelete:
		if !exists || list.OwnerID != user {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		delete(s.lists, listID)
		respond(w, 200, 200, "success", map[string]interface{}{"deleted": true, "id": listID})
		return true
	case len(parts) == 3 && parts[1] == "members":
		targetID, idOk := b31ParsePositiveID(parts[2])
		if !idOk {
			return false
		}
		if !exists || list.OwnerID != user {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		if r.Method == http.MethodPost {
			// 双向屏蔽关系禁止加入列表，防止绕过屏蔽继续聚合对方内容。
			if s.isBlockedPair(user, targetID) {
				respond(w, 422, 42201, "存在双向屏蔽关系，禁止加入列表", nil)
				return true
			}
			// 重复添加保持幂等，仅新增成员时检查单列表 200 人上限。
			if !list.members[targetID] {
				if len(list.members) >= b31MaxMembersPerList {
					respond(w, 422, 42201, "单个列表最多包含 200 名成员", nil)
					return true
				}
				list.members[targetID] = true
			}
			respond(w, 200, 200, "success", b31SummarizeList(list))
			return true
		}
		if r.Method == http.MethodDelete {
			delete(list.members, targetID)
			respond(w, 200, 200, "success", b31SummarizeList(list))
			return true
		}
	case len(parts) == 2 && parts[1] == "timeline" && r.Method == http.MethodGet:
		if !exists || (list.Visibility == "private" && list.OwnerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		out := make([]b31ThreadPost, 0)
		// 仅聚合列表内成员的公开帖或查看者本人帖，且剔除查看者与作者之间的屏蔽关系。
		for _, post := range s.posts {
			if list.members[post.AuthorID] && (post.Visibility == "public" || post.AuthorID == user) && !s.isBlockedPair(user, post.AuthorID) {
				out = append(out, *post)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].ID > out[j].ID })
		respond(w, 200, 200, "success", out)
		return true
	}
	return false
}
