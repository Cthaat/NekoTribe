// 本文件实现当前用户的屏蔽（blocks）与静音（mutes）关系管理，包括分页查询、事务性增删及静音过期时间校验。
// 同时提供跨文件复用的关系分页查询（listRelationshipRows）、防死锁双人加锁（lockVisibilityPair）
// 以及统一分页 JSON 写出（writeRelationshipPage），被 user_follow.go 直接共享。
// 核心不变量：新增屏蔽/静音前按用户 ID 升序加行锁并校验目标活跃；屏蔽目标时在同一事务内自动清除双方关注关系。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// visibilityKind 标识当前用户管理的可见性控制类别（屏蔽或静音）。
type visibilityKind string

const (
	visibilityBlocks visibilityKind = "blocks"
	visibilityMutes  visibilityKind = "mutes"
)

// visibilitySQL 在启动期一次性解码内嵌的用户关系 SQL 契约，供本文件与 user_follow.go 共同检索。
var visibilitySQL = mustVisibilitySQL()

// mustVisibilitySQL 反序列化 contracts.UserVisibilitySQL；若内嵌 SQL 契约损坏则在初始化期立即 panic。
func mustVisibilitySQL() map[string]string {
	var queries map[string]string
	if err := json.Unmarshal(contracts.UserVisibilitySQL, &queries); err != nil {
		panic("invalid user visibility SQL contract")
	}
	return queries
}

// visibilityItem 表示关系列表中的单个用户条目。
// ExpiresAt 采用双重指针以精确区分三种序列化语义：nil 时省略字段（关注/屏蔽列表），
// 指向 nil 时输出 `"expires_at": null`（永久静音），指向字符串时输出截止时间。
type visibilityItem struct {
	PublicUser
	ExpiresAt **string `json:"expires_at,omitempty"`
}

// userVisibilityStore 定义屏蔽/静音路由所需的分页查询与增删仓储接口。
type userVisibilityStore interface {
	ListUserVisibility(context.Context, int64, visibilityKind, SessionPage) ([]visibilityItem, int64, error)
	WriteUserVisibility(context.Context, int64, int64, visibilityKind, bool, *string) (bool, error)
}

// ListUserVisibility 分页查询当前用户的屏蔽或静音列表，委托给通用关系查询方法。
func (s OracleSessions) ListUserVisibility(ctx context.Context, viewer int64, kind visibilityKind, page SessionPage) ([]visibilityItem, int64, error) {
	return s.listRelationshipRows(ctx, viewer, nil, string(kind), page)
}

// listRelationshipRows 按 SQL 契约键 kind 执行分页关系查询（兼容 blocks/mutes 及 followers/following/mutual-following）。
// target 为 nil 时表示查询 viewer 自身的可见性列表，否则绑定 target_id 查询指定用户的关注关系。
func (s OracleSessions) listRelationshipRows(ctx context.Context, viewer int64, target *int64, kind string, page SessionPage) ([]visibilityItem, int64, error) {
	binds := []any{sql.Named("viewer_id", viewer), sql.Named("start_row", page.Start), sql.Named("end_row", page.End)}
	if target != nil {
		binds = append(binds, sql.Named("target_id", *target))
	}
	rows, err := s.DB.QueryContext(ctx, visibilitySQL[kind], binds...)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	list := []visibilityItem{}
	var total int64
	for rows.Next() {
		var expiry sql.NullString
		profile, err := scanPublicUser(rows, &expiry, &total)
		if err != nil {
			return nil, 0, errSessionStore
		}
		// 仅含统计行或左连接空用户时跳过数据项组装，保留窗口函数写回的 total。
		if profile.UserID == 0 {
			continue
		}
		item := visibilityItem{PublicUser: profile}
		// 仅静音列表显式输出 expires_at（无到期时间时仍需输出 null）。
		if kind == string(visibilityMutes) {
			var value *string
			if expiry.Valid {
				value = &expiry.String
			}
			item.ExpiresAt = &value
		}
		list = append(list, item)
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return list, total, nil
}

// WriteUserVisibility 执行屏蔽或静音的写入（remove=false）与解除（remove=true）。
// 返回值 first=false 且 err=nil 表示目标用户不存在或未处于活跃状态，由路由层映射为 404。
func (s OracleSessions) WriteUserVisibility(ctx context.Context, actor, target int64, kind visibilityKind, remove bool, expiry *string) (bool, error) {
	binds := []any{sql.Named("actor_id", actor), sql.Named("target_id", target)}
	// 解除屏蔽/静音为幂等删除，无需加双人锁或检查目标账号状态。
	if remove {
		statement := visibilitySQL["unblock"]
		if kind == visibilityMutes {
			statement = visibilitySQL["unmute"]
		}
		_, err := s.execute(ctx, statement, binds...)
		return err == nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, errSessionStore
	}
	defer tx.Rollback()
	var id int64
	// 按用户 ID 升序锁定双方用户行，防止并发双向屏蔽或与关注操作交叉死锁。
	if found, err := lockVisibilityPair(ctx, tx, actor, target); !found || err != nil {
		return false, err
	}
	// 仅允许对活跃账号建立屏蔽或静音关系。
	if err = tx.QueryRowContext(ctx, visibilitySQL["activeTarget"], sql.Named("target_id", target)).Scan(&id); err != nil {
		return false, visibilityTargetError(err)
	}
	if kind == visibilityBlocks {
		// 屏蔽生效后必须在同一事务内双向取消关注关系，保持关注与屏蔽状态互斥。
		if _, err = tx.ExecContext(ctx, visibilitySQL["block"], binds...); err == nil {
			_, err = tx.ExecContext(ctx, visibilitySQL["cancelFollows"], binds...)
		}
	} else {
		// Oracle 带时区时间戳解析期望数字偏移，将 RFC3339 尾部 Z 规范为 +00:00。
		var expires any
		if expiry != nil {
			expires = strings.TrimSuffix(*expiry, "Z") + "+00:00"
		}
		_, err = tx.ExecContext(ctx, visibilitySQL["mute"], append(binds, sql.Named("expires_at", expires))...)
	}
	if err != nil || tx.Commit() != nil {
		return false, errSessionStore
	}
	return true, nil
}

// lockVisibilityPair 按用户 ID 升序依次对参与者执行行锁（actor==target 时仅锁一行），
// 以固定加锁顺序消除并发双人关系变更中的死锁风险；任一用户不存在时返回 (false, nil)。
func lockVisibilityPair(ctx context.Context, tx *sql.Tx, actor, target int64) (bool, error) {
	ids := []int64{min(actor, target)}
	if actor != target {
		ids = append(ids, max(actor, target))
	}
	var id int64
	for _, user := range ids {
		if err := tx.QueryRowContext(ctx, visibilitySQL["lockUser"], sql.Named("user_id", user)).Scan(&id); err != nil {
			return false, visibilityTargetError(err)
		}
	}
	return true, nil
}

// visibilityTargetError 将 sql.ErrNoRows 转换为 nil（交由布尔返回值表达“目标缺失”），其他数据库错误统一归并为 errSessionStore。
func visibilityTargetError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return errSessionStore
}

// visibilityExpiryPattern 严格限定静音过期时间必须为完整 ISO-8601/RFC3339 日期时间（含明确时区偏移或 Z）。
var visibilityExpiryPattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)

// parseMuteExpiry 解析并校验可选静音过期时间：空值表示永久静音（返回 nil, true），
// 非空字符串需同时满足正则格式、RFC3339Nano 解析及 UTC 年份 [1, 9999]，最终归一化为 UTC 毫秒格式。
func parseMuteExpiry(value any) (*string, bool) {
	if value == nil || value == "" {
		return nil, true
	}
	raw, ok := value.(string)
	if !ok || !visibilityExpiryPattern.MatchString(raw) || strings.HasPrefix(raw, "0000") {
		return nil, false
	}
	instant, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || instant.UTC().Year() < 1 || instant.UTC().Year() > 9999 {
		return nil, false
	}
	utc := instant.UTC().Format("2006-01-02T15:04:05.000Z")
	return &utc, true
}

// handleUserVisibility 匹配并分发 /api/v2/users/me/(blocks|mutes) 列表查询与 /{target_id} 增删路由。
// 命中并处理请求返回 true，否则返回 false 交由后续路由继续匹配。
func handleUserVisibility(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/users/me/")
	if !ok {
		return false
	}
	group, raw, hasTarget := strings.Cut(path, "/")
	kind := visibilityKind(group)
	if kind != visibilityBlocks && kind != visibilityMutes {
		return false
	}
	if !hasTarget && r.Method == http.MethodGet {
		listUserVisibility(w, r, codec, repository, config, kind)
		return true
	}
	// 仅接受单段 target_id 的 POST（添加）或 DELETE（移除），拒绝额外嵌套路径。
	if hasTarget && raw != "" && !strings.Contains(raw, "/") && (r.Method == http.MethodPost || r.Method == http.MethodDelete) {
		writeUserVisibility(w, r, codec, repository, kind, raw)
		return true
	}
	return false
}

// listUserVisibility 处理当前用户的屏蔽/静音分页列表查询，并统一规范化每条记录的头像地址。
func listUserVisibility(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, kind visibilityKind) {
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	store, ok := repository.(userVisibilityStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	list, total, err := store.ListUserVisibility(r.Context(), viewer, kind, page)
	if err == nil {
		for i := range list {
			list[i].AvatarURL, err = normalizeAvatarURL(config.Storage, list[i].AvatarURL)
			if err != nil {
				break
			}
		}
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	writeRelationshipPage(w, list, total, page)
}

// writeRelationshipPage 统一编码关注、屏蔽、静音等用户关系分页响应，确保空列表输出 [] 而非 null，并附带 has_next 元数据。
func writeRelationshipPage[T any](w http.ResponseWriter, list []T, total int64, page SessionPage) {
	if list == nil {
		list = []T{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": list, "meta": map[string]any{
		"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total),
	}})
}

// writeUserVisibility 处理屏蔽/静音目标用户的添加与解除请求：
// 鉴权 -> 严格校验 target_id（含 JS 安全整数上限）-> 禁止自屏蔽/自静音 -> 按需解析静音过期时间 -> 写库并返回最新关系状态。
func writeUserVisibility(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, kind visibilityKind, raw string) {
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	// 对路径参数反转义并校验为合法正整数 ID（上限不超过 Number.MAX_SAFE_INTEGER）。
	raw, err := url.PathUnescape(raw)
	target, parseErr := strconv.ParseInt(raw, 10, 64)
	if err != nil || parseErr != nil || !publicID.MatchString(raw) || target > 9007199254740991 {
		respond(w, 400, 40001, "target_id 参数错误", nil)
		return
	}
	remove := r.Method == http.MethodDelete
	// 禁止新增针对自身的屏蔽或静音；解除自身关系仍允许按幂等流程通过。
	if actor == target && !remove {
		message := "不能屏蔽自己"
		if kind == visibilityMutes {
			message = "不能静音自己"
		}
		respond(w, 422, 42201, message, nil)
		return
	}
	var expiry *string
	// 新增静音且客户端携带非空请求体时，解析可选 expires_at 截止时间；空请求体表示永久静音。
	if !remove && kind == visibilityMutes && r.ContentLength != 0 {
		body, valid := readLoginBody(r)
		if !valid {
			respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
			return
		}
		expiry, valid = parseMuteExpiry(body["expires_at"])
		if !valid {
			respond(w, 400, 40001, "expires_at 参数错误", nil)
			return
		}
	}
	store, ok := repository.(userVisibilityStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	found, err := store.WriteUserVisibility(r.Context(), actor, target, kind, remove, expiry)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	result := map[string]any{"target_user_id": target, "relationship": "none"}
	if !remove {
		result["relationship"] = "blocking"
		if kind == visibilityMutes {
			result["relationship"] = "muted"
			result["expires_at"] = expiry
		}
	}
	respond(w, 200, 200, "success", result)
}
