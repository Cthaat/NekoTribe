// 本文件实现用户主页置顶帖子的完整服务端逻辑，包括契约 SQL 加载、Schema 校验、
// Oracle 读写事务以及 GET/PUT/DELETE /api/v2/users/{id|me}/pinned-post 路由处理与详情水合。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// profilePinnedPostSQL 在初始化时解析 contracts.ProfilePinnedPost 中的读写 SQL 契约。
var profilePinnedPostSQL = func() map[string]string {
	var definition struct {
		SQL map[string]string `json:"sql"`
	}
	if json.Unmarshal(contracts.ProfilePinnedPost, &definition) != nil {
		panic("invalid profile pinned post contract")
	}
	return definition.SQL
}()

// 主页置顶模块的领域错误，用于区分表结构未就绪（503）与目标帖子/用户不存在（404）。
var (
	errProfilePinUnavailable  = errors.New("profile pin schema unavailable")
	errProfilePinPostMissing  = errors.New("eligible post not found")
	errProfilePinOwnerMissing = errors.New("pin owner not found")
)

// profilePinnedPostStore 定义主页置顶帖 ID 读取与设置/清除的仓储接口。
type profilePinnedPostStore interface {
	ProfilePinnedPostID(context.Context, int64, int64) (int64, error)
	SetProfilePinnedPost(context.Context, int64, *int64) error
}

// profilePinConnection 获取独立数据库连接并校验 profile-pinned-post Schema 契约是否就绪。
func (s OracleSessions) profilePinConnection(ctx context.Context) (*sql.Conn, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	var catalog schemaCatalog
	if json.Unmarshal(contracts.ProfilePinnedPostSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, conn, catalog, "profile-pinned-post") != nil {
		_ = conn.Close()
		return nil, errProfilePinUnavailable
	}
	return conn, nil
}

// ProfilePinnedPostID 查询目标主页在 viewer 视角下的置顶帖 ID；无置顶或不可见时返回 0。
func (s OracleSessions) ProfilePinnedPostID(ctx context.Context, viewer, profile int64) (int64, error) {
	conn, err := s.profilePinConnection(ctx)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	var id int64
	err = conn.QueryRowContext(ctx, profilePinnedPostSQL["read"], sql.Named("profile_id", profile), sql.Named("viewer_id", viewer)).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, errSessionStore
	}
	return id, nil
}

// SetProfilePinnedPost 在单一事务内为当前用户设置或清除主页置顶帖（post 为 nil 表示取消置顶）。
func (s OracleSessions) SetProfilePinnedPost(ctx context.Context, owner int64, post *int64) error {
	conn, err := s.profilePinConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	if err := writeProfilePinnedPost(ctx, tx, owner, post); err != nil {
		return err
	}
	if tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

// writeProfilePinnedPost 先校验操作者存在；若 post 为 nil 则删除置顶记录，
// 否则先通过 eligible 契约查询核实帖子归属与可置顶条件后再写入置顶映射。
func writeProfilePinnedPost(ctx context.Context, tx *sql.Tx, owner int64, post *int64) error {
	userID := sql.Named("user_id", owner)
	var found int64
	err := tx.QueryRowContext(ctx, profilePinnedPostSQL["owner"], userID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return errProfilePinOwnerMissing
	}
	if err != nil {
		return errSessionStore
	}
	if post == nil {
		// 取消置顶具备幂等性：原本无置顶（removed == 0）也视为成功。
		removed, err := postTxExecute(ctx, tx, profilePinnedPostSQL["remove"], userID)
		if err != nil || removed < 0 || removed > 1 {
			return errSessionStore
		}
		return nil
	}
	postID := sql.Named("post_id", *post)
	err = tx.QueryRowContext(ctx, profilePinnedPostSQL["eligible"], postID, userID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return errProfilePinPostMissing
	}
	if err != nil {
		return errSessionStore
	}
	return writeOneChatRow(ctx, tx, profilePinnedPostSQL["write"], userID, postID)
}

// writeProfilePinnedPostError 将置顶领域错误统一转换为 HTTP 404/503/500 JSON 响应。
func writeProfilePinnedPostError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errProfilePinUnavailable):
		respond(w, 503, 50301, "置顶服务暂不可用", nil)
	case errors.Is(err, errProfilePinPostMissing):
		respond(w, 404, 40401, "帖子不存在", nil)
	case errors.Is(err, errProfilePinOwnerMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
}

// profilePinnedPostRoute 路由并处理主页置顶帖接口：
// - GET /api/v2/users/{id}/pinned-post：查询任意用户主页可见的置顶帖；
// - PUT/DELETE /api/v2/users/me/pinned-post：仅允许当前登录用户修改或清除自己的置顶帖。
func profilePinnedPostRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, storage StorageURLPolicy) bool {
	base, match := strings.CutSuffix(r.URL.EscapedPath(), "/pinned-post")
	raw, valid := publicProfileSegment(base)
	get := r.Method == http.MethodGet
	put := r.Method == http.MethodPut
	// 写操作仅匹配 /me/pinned-post 的 PUT 与 DELETE，其余路径/方法交由后续路由处理。
	if !match || !valid || !get && (raw != "me" || !put && r.Method != http.MethodDelete) {
		return false
	}
	store, _ := repo.(profilePinnedPostStore)
	if get {
		viewer, profile, ok := interactionIdentity(w, r, codec, repo, raw)
		if ok {
			getProfilePinnedPost(w, r.Context(), repo, store, storage, viewer, profile)
		}
		return true
	}
	owner, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	var post *int64
	if put {
		// 严格限制请求体大小不超过 4KB，且只接受包含单一合法 post_id 字段的 JSON 对象。
		const limit = 4096
		raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
		var body map[string]any
		if err != nil || len(raw) > limit || json.Unmarshal(raw, &body) != nil || len(body) != 1 {
			respond(w, 400, 40001, "post_id 参数错误", nil)
			return true
		}
		id, valid := chatSendID(body["post_id"])
		if !valid {
			respond(w, 400, 40001, "post_id 参数错误", nil)
			return true
		}
		post = &id
	}
	if store == nil {
		writeProfilePinnedPostError(w, errProfilePinUnavailable)
		return true
	}
	if err := store.SetProfilePinnedPost(r.Context(), owner, post); err != nil {
		writeProfilePinnedPostError(w, err)
		return true
	}
	if put {
		respond(w, 200, 200, "success", struct {
			PostID int64 `json:"post_id"`
		}{*post})
	} else {
		respond(w, 200, 200, "success", nil)
	}
	return true
}

// getProfilePinnedPost 读取置顶帖 ID 后二次校验帖子当前对 viewer 的可见性与作者归属并水合详情；
// 若帖子已不可见或水合时出现并发 404，则安全降级返回 {"post": null} 而非整接口报错。
func getProfilePinnedPost(w http.ResponseWriter, ctx context.Context, repo SessionRepository, store profilePinnedPostStore,
	storage StorageURLPolicy, viewer, profile int64) {
	if store == nil {
		writeProfilePinnedPostError(w, errProfilePinUnavailable)
		return
	}
	id, err := store.ProfilePinnedPostID(ctx, viewer, profile)
	if err != nil {
		writeProfilePinnedPostError(w, err)
		return
	}
	var pinned *PostDetail
	if id != 0 {
		detail, ok := repo.(postDetailStore)
		if !ok {
			writeProfilePinnedPostError(w, errSessionStore)
			return
		}
		post, found, err := detail.ReadVisiblePost(ctx, &viewer, id)
		if err != nil {
			writeProfilePinnedPostError(w, err)
			return
		}
		// 仅当帖子仍可见且确属主页主人本人时才输出，并发删帖导致的 404 按无置顶处理。
		if found && post.Author.UserID == profile {
			post, failure := hydratePost(ctx, detail, &viewer, post, storage)
			if failure == nil {
				pinned = &post
			} else if failure.status != http.StatusNotFound {
				respond(w, failure.status, failure.status*100+1, failure.message, nil)
				return
			}
		}
	}
	respond(w, 200, 200, "success", struct {
		Post *PostDetail `json:"post"`
	}{pinned})
}
