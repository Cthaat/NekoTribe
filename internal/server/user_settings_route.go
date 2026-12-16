// 本文件实现当前用户设置的 HTTP 读取（GET）与局部更新（PATCH）处理器。
// 下游调用 user_settings_patch.go 解析白名单补丁、user_settings_repository.go 读写 Oracle，
// 并在 show_online_status 变更后通过 PresencePublisher 广播在线状态变化。
// 核心不变量：响应统一禁止缓存（private, no-store），在线状态推送失败仅记录日志降级而不回滚已落库设置。
package server

import (
	"context"
	"errors"
	"log"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// userSettingsStore 抽象读取当前用户设置的最小仓储接口。
type userSettingsStore interface {
	GetUserSettings(context.Context, int64) (userSettings, error)
}

// userSettingsPatchStore 抽象局部更新设置与查询最新在线状态快照的最小仓储接口。
type userSettingsPatchStore interface {
	PatchUserSettings(context.Context, int64, settingsPatch) (userSettings, error)
	UserPresence(context.Context, int64) (userPresence, error)
}

// patchUserSettings 处理 PATCH /api/v2/users/me/settings：
// 鉴权 -> 解析并校验 JSON 补丁 -> 落库更新 -> 按需推送在线状态变更 -> 返回最新设置快照。
func patchUserSettings(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	patch, err := parseSettingsPatch(body)
	if err != nil {
		respond(w, 400, 40001, err.Error(), nil)
		return
	}
	store, ok := repository.(userSettingsPatchStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	settings, err := store.PatchUserSettings(r.Context(), user, patch)
	if settingsMissingResponse(w, err) {
		return
	}
	// 数据库表结构契约未就绪时返回 503，提示客户端稍后重试。
	if errors.Is(err, errSettingsSchema) {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 修改了 show_online_status 时，重新计算用户对外在线状态并尽力向实时总线广播。
	if patch.PublishPresence {
		presence, presenceErr := store.UserPresence(r.Context(), user)
		if presenceErr != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		// 在线状态推送链路不可用时仅记日志降级，避免影响已持久化成功的设置保存体验。
		if config.PresencePublisher == nil || config.PresencePublisher.PublishPresence(r.Context(), presence) != nil {
			log.Print("presence delivery unavailable")
		}
	}
	respond(w, 200, 200, "success", settings)
}

// getUserSettings 处理 GET /api/v2/users/me/settings，鉴权后读取（并在缺失时自动初始化）当前用户设置。
func getUserSettings(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	store, ok := repository.(userSettingsStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	settings, err := store.GetUserSettings(r.Context(), user)
	if settingsMissingResponse(w, err) {
		return
	}
	if errors.Is(err, errSettingsSchema) {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "success", settings)
}

// settingsMissingResponse 统一将用户缺失与设置行缺失哨兵错误转换为 404 响应；已处理时返回 true。
func settingsMissingResponse(w http.ResponseWriter, err error) bool {
	if errors.Is(err, errSettingsUserMissing) {
		respond(w, 404, 40401, "用户不存在", nil)
		return true
	}
	if errors.Is(err, errSettingsMissing) {
		respond(w, 404, 40401, "用户设置不存在", nil)
		return true
	}
	return false
}
