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

const (
	b31MaxThreadPosts    = 25
	b31MaxListsPerUser   = 20
	b31MaxMembersPerList = 200
)

type b31ThreadPost struct {
	ID             int64  `json:"id"`
	AuthorID       int64  `json:"authorId"`
	ThreadID       int64  `json:"threadId"`
	ThreadPosition int    `json:"threadPosition"`
	Content        string `json:"content"`
	Visibility     string `json:"visibility"`
	CreatedAt      string `json:"createdAt"`
}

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

func (s *b31SocialState) isBlockedPair(a, b int64) bool {
	return s.blockedPairs[fmt.Sprintf("%d:%d", a, b)] || s.blockedPairs[fmt.Sprintf("%d:%d", b, a)]
}

func b31ParsePositiveID(raw string) (int64, bool) {
	if raw == "" || strings.HasPrefix(raw, "0") {
		return 0, false
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	return v, err == nil && v > 0
}

func b31SummarizeList(l *b31UserList) b31UserList {
	out := *l
	out.MemberCount = len(l.members)
	out.members = nil
	return out
}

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
		vis, _ := body["visibility"].(string)
		if vis != "followers" && vis != "private" {
			vis = "public"
		}
		contents := make([]string, 0, len(rawItems))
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
	case len(parts) == 1 && r.Method == http.MethodPatch:
		if !exists || list.OwnerID != user {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		body, bodyOk := readLoginBody(r)
		if !bodyOk {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		if rawName, has := body["name"]; has {
			name, isStr := rawName.(string)
			name = strings.TrimSpace(name)
			if !isStr || utf8.RuneCountInString(name) < 1 || utf8.RuneCountInString(name) > 64 {
				respond(w, 422, 42201, "列表名称长度须为 1-64 字符", nil)
				return true
			}
			list.Name = name
		}
		if rawDesc, has := body["description"]; has {
			if rawDesc == nil {
				list.Description = ""
			} else {
				desc, isStr := rawDesc.(string)
				if !isStr || utf8.RuneCountInString(strings.TrimSpace(desc)) > 256 {
					respond(w, 422, 42201, "列表简介最多 256 字符", nil)
					return true
				}
				list.Description = strings.TrimSpace(desc)
			}
		}
		if rawVis, has := body["visibility"]; has {
			v, _ := rawVis.(string)
			if v != "public" && v != "private" {
				respond(w, 422, 42201, "visibility 仅支持 public 或 private", nil)
				return true
			}
			list.Visibility = v
		}
		list.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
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
			if s.isBlockedPair(user, targetID) {
				respond(w, 422, 42201, "存在双向屏蔽关系，禁止加入列表", nil)
				return true
			}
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
