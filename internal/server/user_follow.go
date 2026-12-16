// 本文件实现用户关注（followers/following/mutual-following）关系的查询、事务性关注/取关写入，
// 以及新增关注后的站内通知持久化与实时推送。
// 上游由 HTTP 路由分发进入 handleUserFollow；下游复用 user_visibility.go 的 SQL 契约、双人加锁与分页响应，
// 并依赖通知存储和 NotificationPublisher 完成关注提醒。
// 核心不变量：写关注前按用户 ID 升序加行锁防死锁，仅实际新插入关注记录时触发通知，且通知失败不回滚已提交事务。
package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// 关注写入的业务哨兵错误：分别由路由层映射为 HTTP 403（存在屏蔽）与 404（目标不可用/不存在）。
var (
	errFollowBlocked = errors.New("follow blocked")
	errFollowMissing = errors.New("follow target missing")
)

// followStore 定义关注路由所需的最小仓储契约，涵盖关系列表查询、关注写入及通知准备/回查。
type followStore interface {
	ListUserFollows(context.Context, int64, int64, string, SessionPage) ([]visibilityItem, int64, error)
	WriteUserFollow(context.Context, int64, int64, bool) (int64, bool, error)
	PrepareFollowNotification(context.Context, int64, int64) (*notificationStored, error)
	NotificationByID(context.Context, int64, int64) (NotificationItem, bool, error)
}

// ListUserFollows 按查看者与目标用户查询粉丝、关注或互关分页列表，直接复用通用关系行查询逻辑。
func (s OracleSessions) ListUserFollows(ctx context.Context, viewer, target int64, kind string, page SessionPage) ([]visibilityItem, int64, error) {
	return s.listRelationshipRows(ctx, viewer, &target, kind, page)
}

// WriteUserFollow 在单个 Oracle 事务内执行关注（remove=false）或取关（remove=true）。
// 返回值依次为目标用户最新粉丝数、本次是否实际新增了一条关注记录（用于触发通知）以及错误。
func (s OracleSessions) WriteUserFollow(ctx context.Context, actor, target int64, remove bool) (int64, bool, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, false, errSessionStore
	}
	defer tx.Rollback()
	// 按用户 ID 升序锁定双方用户行，避免并发互相关注或关注/屏蔽交叉操作引发数据库死锁。
	found, err := lockVisibilityPair(ctx, tx, actor, target)
	if err != nil {
		return 0, false, err
	}
	if !found {
		// 取关不存在的用户视为幂等成功；关注缺失目标则明确返回 404 语义错误。
		if remove {
			return 0, false, nil
		}
		return 0, false, errFollowMissing
	}
	binds := []any{sql.Named("actor_id", actor), sql.Named("target_id", target)}
	if !remove {
		// 新增关注前额外校验目标账号处于活跃态，且双方之间不存在任意方向的屏蔽关系。
		var id, blocked int64
		err = tx.QueryRowContext(ctx, visibilitySQL["activeTarget"], binds[1]).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, false, errFollowMissing
		}
		if err != nil || tx.QueryRowContext(ctx, visibilitySQL["blocked"], binds...).Scan(&blocked) != nil {
			return 0, false, errSessionStore
		}
		if blocked > 0 {
			return 0, false, errFollowBlocked
		}
	}
	statement := visibilitySQL["follow"]
	if remove {
		statement = visibilitySQL["unfollow"]
	}
	result, err := tx.ExecContext(ctx, statement, binds...)
	if err != nil {
		return 0, false, errSessionStore
	}
	// 单次关注或取关最多影响 1 行；大于 1 说明唯一约束或 SQL 契约异常，拒绝提交。
	changed, err := result.RowsAffected()
	if err != nil || changed > 1 {
		return 0, false, errSessionStore
	}
	// 事务提交前回查目标用户最新粉丝总数，保证响应计数与本次变更保持一致。
	var count sql.NullInt64
	err = tx.QueryRowContext(ctx, visibilitySQL["followCount"], binds[1]).Scan(&count)
	if err != nil && !errors.Is(err, sql.ErrNoRows) || tx.Commit() != nil {
		return 0, false, errSessionStore
	}
	// 仅当本次确实新插入 1 条关注记录（非重复关注、非取关）时标记需要发送关注通知。
	return count.Int64, !remove && changed == 1, nil
}

// PrepareFollowNotification 为新增关注构建并持久化一条站内 follow 通知。
// 若发起者昵称/用户名不可得，则降级显示为“有人”。
func (s OracleSessions) PrepareFollowNotification(ctx context.Context, actor, target int64) (*notificationStored, error) {
	var name sql.NullString
	err := s.DB.QueryRowContext(ctx, visibilitySQL["followActor"], sql.Named("actor_id", actor)).Scan(&name)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, errSessionStore
	}
	if !name.Valid || name.String == "" {
		name.String = "有人"
	}
	resource := "user"
	return s.storeNotification(ctx, notificationInput{
		UserID: target, ActorID: &actor, Type: "follow", Title: name.String + " 关注了你",
		Message: "你收到了一个新的关注。", ResourceType: &resource, ResourceID: &actor,
		Priority: "normal", MetadataJSON: fmt.Sprintf(`{"target_user_id":%d,"event":"user_follow"}`, actor),
	})
}

// handleUserFollow 处理 /api/v2/users/{target_id}/(followers|following|mutual-following) 路由。
// 仅当路径与 HTTP 方法均属于关注接口范围时返回 true（表示已接管响应），否则返回 false 交由其他路由继续匹配。
func handleUserFollow(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/users/")
	raw, kind, scoped := strings.Cut(path, "/")
	if !ok || !scoped || raw == "" ||
		(kind != "followers" && kind != "following" && kind != "mutual-following") {
		return false
	}
	// 写操作（POST 关注 / DELETE 取关）仅开放于 followers 子路径；following 与 mutual-following 仅支持 GET 查询。
	if r.Method != http.MethodGet && (kind != "followers" || (r.Method != http.MethodPost && r.Method != http.MethodDelete)) {
		return false
	}
	// 校验当前操作者登录态并解析路径中的目标用户 ID。
	actor, target, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return true
	}
	store, ok := repository.(followStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if r.Method == http.MethodGet {
		page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
		rows, total, err := store.ListUserFollows(r.Context(), actor, target, kind, page)
		if err == nil {
			// 将存储层返回的头像路径统一规范为对外可访问 URL，任一条目失败即中止并返回 500。
			for i := range rows {
				rows[i].AvatarURL, err = normalizeAvatarURL(config.Storage, rows[i].AvatarURL)
				if err != nil {
					break
				}
			}
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
		} else {
			writeRelationshipPage(w, rows, total, page)
		}
		return true
	}
	remove := r.Method == http.MethodDelete
	// 禁止用户关注自己，但允许对自己的幂等取关请求正常向下执行。
	if !remove && actor == target {
		respond(w, 422, 42201, "不能关注自己", nil)
		return true
	}
	count, inserted, err := store.WriteUserFollow(r.Context(), actor, target, remove)
	switch {
	case errors.Is(err, errFollowBlocked):
		respond(w, 403, 40301, "无法关注该用户", nil)
	case errors.Is(err, errFollowMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		// 仅在首次产生有效关注记录时推送通知，重复关注不会重复打扰被关注者。
		if inserted {
			deliverFollowNotification(r.Context(), repository, store, config, actor, target)
		}
		relation := "following"
		if remove {
			relation = "none"
		}
		respond(w, 200, 200, "success", map[string]any{"target_user_id": target, "relationship": relation, "followers_count": count})
	}
	return true
}

// deliverFollowNotification 尽力落库并实时推送关注通知。
// 通知链路作为关注事务的旁路副作用执行：任一步骤出错仅记录日志，不影响关注接口成功返回。
func deliverFollowNotification(ctx context.Context, repository SessionRepository, store followStore, config RefreshConfig, actor, target int64) {
	stored, err := store.PrepareFollowNotification(ctx, actor, target)
	if err != nil {
		log.Print("follow notification unavailable")
		return
	}
	// 若目标用户关闭了推送通知或未配置实时发布器，则在完成入库后直接返回。
	if stored == nil || !stored.PushEnabled || config.NotificationPublisher == nil {
		return
	}
	// 回查完整通知视图并补全关联用户信息与头像 URL，再向目标用户通道发布实时事件。
	item, found, err := store.NotificationByID(ctx, target, stored.ID)
	if err != nil || found && (hydrateNotification(ctx, repository, target, &item, config.Storage) != nil ||
		config.NotificationPublisher.Publish(ctx, target, "notification_created", map[string]any{"notification": item, "notification_type": "follow"}) != nil) {
		log.Print("follow notification unavailable")
	}
}
