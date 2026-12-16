// server.go 构建 Go 后端主 HTTP 处理器，负责全量路由分发、遥测包装、Access Token 提取、
// 统一 JSON 响应编码以及基于白名单与路径语义的 CORS 预检控制。
package server

import (
	"context"
	"encoding/json"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// SessionRepository 定义认证会话的核心生命周期操作，其他业务仓储接口通常通过类型断言按需扩展。
type SessionRepository interface {
	Touch(context.Context, auth.Claims) (int64, error)
	Revoke(context.Context, int64, string) (int64, error)
	RevokeOthers(context.Context, int64, string) (int64, error)
}

// CorsPolicy 定义允许跨域访问的源白名单以及是否自动放行本机环回地址（开发模式）。
type CorsPolicy struct {
	Origins   []string
	Localhost bool
}

// NewHandler 使用默认 RefreshConfig 构造带可观测性中间件的根 HTTP 处理器。
func NewHandler(codec *auth.TokenManager, repository SessionRepository, cors CorsPolicy) http.Handler {
	return NewHandlerWithConfig(codec, repository, cors, RefreshConfig{})
}

// NewHandlerWithConfig 根据完整运行配置初始化遥测指标（按开关裁剪未启用的 AI 子系统指标并关联 Oracle 连接池）
// 并返回包裹全量路由分发器的 observedHTTP 处理器。
func NewHandlerWithConfig(codec *auth.TokenManager, repository SessionRepository, cors CorsPolicy, refresh RefreshConfig) http.Handler {
	t := newTelemetry(refresh.metricsToken)
	// 根据功能开关裁剪或注册对应 AI 指标槽位，避免指标端点暴露未启用能力。
	if refresh.aiTranslation != nil {
		t.translation = true
	} else {
		delete(t.metrics.ai, aiTranslationOperation)
	}
	if refresh.postSummaryEnabled {
		t.postSummary = true
		t.metrics.ai[postSummaryOperation] = &aiRunMetrics{}
	}
	t.channelDigest = refresh.channelDigestEnabled
	t.knowledgeDocs = refresh.knowledgeDocsEnabled
	if !refresh.channelDigestEnabled {
		delete(t.metrics.ai, channelDigestOperation)
	}
	// 当底层仓储为 OracleSessions 时挂载 DB 句柄以采集连接池运行状态。
	switch repo := repository.(type) {
	case OracleSessions:
		t.oracle = repo.DB
	case *OracleSessions:
		t.oracle = repo.DB
	}
	return observedHTTP{telemetry: t, next: newHTTPRoutes(codec, repository, cors, refresh)}
}

// newHTTPRoutes 装配所有 HTTP/WebSocket 业务路由及其前置上下文注入、CORS、准入控制与会话吊销兜底逻辑。
func newHTTPRoutes(codec *auth.TokenManager, repository SessionRepository, cors CorsPolicy, refresh RefreshConfig) http.Handler {
	refresh = refresh.defaults()
	if refresh.unreadSummary && refresh.unreadCacheEnabled {
		refresh.unreadSamples = newUnreadSampleCache(repository, refresh.Admission)
	}
	if refresh.linkPreview == nil {
		refresh.linkPreview = newLinkPreviewService(refresh.NotificationPublisher)
	}
	b31RT := newB31Runtime()
	b31Social := newB31SocialState()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 1. 按功能开关向请求 Context 注入 Schema 目录、特性配置与事件发布器，供下游仓储与处理器读取。
		if refresh.b23Schema != nil {
			r = r.WithContext(refresh.WithSchemaCatalog(r.Context()))
		}
		if refresh.bookmarkCatalog != nil {
			r = r.WithContext(context.WithValue(r.Context(), bookmarkCatalogContext{}, refresh.bookmarkCatalog))
		}
		if refresh.LocalStorage.mediaDraft {
			r = r.WithContext(context.WithValue(r.Context(), mediaDraftContext{}, refresh.LocalStorage))
		}
		if refresh.unreadSummary {
			r = r.WithContext(withUnreadPublisher(r.Context(), refresh))
		}
		if refresh.postRevisions.enabled || refresh.postRevisions.catalog != nil {
			r = r.WithContext(context.WithValue(r.Context(), postRevisionsContext{}, refresh.postRevisions))
		}
		if refresh.chatThread.effectiveJoinVerified {
			r = r.WithContext(context.WithValue(r.Context(), chatThreadContextKey{}, refresh.chatThread))
		}
		// 2. 对私有媒体内容路径预置禁缓存与防 MIME 嗅探头，先于 CORS 预检生效。
		privateMediaID, privateMedia := privateMediaContentSegment(r.URL.EscapedPath())
		if privateMedia {
			w.Header().Set("Cache-Control", "private, no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			if r.Method == http.MethodOptions {
				w.Header().Set("Allow", "GET, HEAD, OPTIONS")
			}
		}
		// 3. 统一处理 CORS 响应头与 OPTIONS 预检、已退役情感分析路由及优先 AI/OG 路由。
		if preflight(w, r, cors) {
			return
		}
		if handleRetiredSentiment(w, r) {
			return
		}
		if aiTranslationRoute(w, r, codec, repository, refresh) || postSummaryRoute(w, r, codec, repository, refresh) ||
			channelDigestRoute(w, r, codec, repository, refresh) || knowledgeDocsRoute(w, r, codec, repository, refresh) {
			return
		}
		if b32OgMetaRoute(w, r) {
			return
		}
		// 4. 所有 /api/v2/ 请求默认禁止缓存并执行准入控制（如全局限流/访问策略拦截）。
		if path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/"); ok {
			w.Header().Set("Cache-Control", "private, no-store")
			if rejectAtAdmission(w, r, refresh, path) {
				return
			}
		}
		// 5. 分发书签合集、帖子修订、私有媒体下载、未读同步与静态/退役存储路径。
		if refresh.bookmarkCollections && bookmarkCollectionsRoute(w, r, codec, repository) {
			return
		}
		if refresh.postRevisions.enabled && postRevisionsRoute(w, r, codec, repository, refresh) {
			return
		}
		if privateMedia {
			switch r.Method {
			case http.MethodGet, http.MethodHead:
				readPrivateMediaContent(w, r, codec, repository, refresh.LocalStorage, privateMediaID)
			default:
				w.Header().Set("Allow", "GET, HEAD, OPTIONS")
				respond(w, 405, 40501, "Method not allowed", nil)
			}
			return
		}
		if refresh.unreadSummary && r.Method == http.MethodGet && r.URL.EscapedPath() == "/api/v2/sync/unread-summary" {
			getUnreadSummary(w, r, codec, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2" {
			w.Header().Set("Cache-Control", "private, no-store")
		}
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && strings.HasPrefix(r.URL.Path, "/storage/") {
			serveLocalStorageWithRepo(w, r, refresh.LocalStorage, repository)
			return
		}
		if retiredStorageRoute(w, r) {
			return
		}
		if r.Method == http.MethodGet && r.URL.EscapedPath() == "/api/health" {
			respond(w, 200, 200, "ok", map[string]string{"status": "ok", "service": "nekotribe-go"})
			return
		}
		// 6. 分发模块化子路由：AI 对话/视觉/用户模型、社交列表与导出、全局搜索、私信、群组与群聊频道。
		if userProviderRoute(w, r, codec, repository, refresh.userProvider) || aiMediaVisionRoute(w, r, codec, repository, refresh) || aiConversationRoute(w, r, codec, repository, refresh) || b31PushPrefsRoute(w, r, codec, repository, b31RT) || b31Social.handleListsThreadsRoute(w, r, codec, repository) || b31Social.handleExportsRoute(w, r, codec, repository) {
			return
		}
		if globalSearchRoute(w, r, codec, repository, refresh) ||
			directConversationsRoute(w, r, codec, repository, refresh) ||
			webRTCIceRoute(w, r, codec, repository, refresh) ||
			linkPreviewRoute(w, r, codec, repository, refresh.linkPreview) ||
			passkeyRoute(w, r, codec, repository, refresh) ||
			githubOAuthRoute(w, r, codec, repository, refresh) ||
			postPollRoute(w, r, codec, repository) ||
			postDraftRoute(w, r, codec, repository, refresh) ||
			profilePinnedPostRoute(w, r, codec, repository, refresh.Storage) ||
			groupActivityRoute(w, r, codec, repository, refresh.Storage) ||
			groupDetailRoute(w, r, codec, repository, refresh.Storage) ||
			groupListRoute(w, r, codec, repository, refresh.Storage) ||
			groupContentRoute(w, r, codec, repository, refresh.Storage) ||
			groupPostWriteRoute(w, r, codec, repository, refresh) ||
			groupCommentWriteRoute(w, r, codec, repository, refresh) ||
			groupAdminRoute(w, r, codec, repository, refresh.Storage) ||
			groupCreateRoute(w, r, codec, repository, refresh.Storage) ||
			groupMembershipRoute(w, r, codec, repository) ||
			groupAdmissionRoute(w, r, codec, repository) ||
			groupOwnershipRoute(w, r, codec, repository) ||
			groupDissolutionRoute(w, r, codec, repository) ||
			groupSettingsRoute(w, r, codec, repository, refresh.Storage) ||
			groupInviteReadsRoute(w, r, codec, repository, refresh.Storage) ||
			groupInviteCreateRoute(w, r, codec, repository, refresh) ||
			directedInviteRoute(w, r, codec, repository, refresh.Storage) ||
			groupMemberListRoute(w, r, codec, repository, refresh.Storage) ||
			directMessagesRoute(w, r, codec, repository, refresh) ||
			directReadStatusRoute(w, r, codec, repository, refresh) ||
			directMessageExtrasRoute(w, r, codec, repository, refresh) ||
			directMessageDeleteRoute(w, r, codec, repository, refresh.DirectEvents) ||
			chatGroupsRoute(w, r, codec, repository) ||
			chatMembersRoute(w, r, codec, repository, refresh.Storage) ||
			chatChannelsRoute(w, r, codec, repository) ||
			chatChannelStatusRoute(w, r, codec, repository) ||
			callHistoryRoute(w, r, codec, repository, refresh) ||
			chatGlobalSearchRoute(w, r, codec, repository, refresh) ||
			chatThreadRoute(w, r, codec, repository, refresh) ||
			chatMessageRoute(w, r, codec, repository, refresh) ||
			chatMutationRoute(w, r, codec, repository, refresh) ||
			chatChannelWriteRoute(w, r, codec, repository) {
			return
		}
		// 7. 分发实时通知 WebSocket、基础认证（登录/OTP/注册）及媒体/头像上传路由。
		if r.Method == http.MethodGet && r.URL.EscapedPath() == "/_ws" {
			notificationWebSocket(w, r, codec, repository, cors, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/tokens" && r.Method == http.MethodPost {
			login(w, r, codec, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/otp/verification" && r.Method == http.MethodPost {
			verifyOTP(w, r, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/otp" && r.Method == http.MethodPost {
			createOTP(w, r, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/registration" && r.Method == http.MethodPost {
			register(w, r, repository, refresh)
			return
		}
		if refresh.LocalStorage.mediaDraft && r.Method == http.MethodPost && r.URL.EscapedPath() == "/api/v2/media/uploads/init" {
			initMultipart(w, r, codec, repository, refresh)
			return
		}
		if id, ok := completeUploadID(r.URL.EscapedPath()); ok && refresh.LocalStorage.mediaDraft && r.Method == http.MethodPost {
			completeMultipart(w, r, codec, repository, refresh, id)
			return
		}
		if privateUpload := r.URL.EscapedPath() == "/api/v2/media/private"; privateUpload ||
			(r.URL.EscapedPath() == "/api/v2/media" && r.Method == http.MethodPost) {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST, OPTIONS")
				respond(w, 405, 40501, "Method not allowed", nil)
				return
			}
			uploadMedia(w, r, codec, repository, refresh, privateUpload)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/avatar" && r.Method == http.MethodPut {
			uploadUserAvatar(w, r, codec, repository, refresh)
			return
		}
		if handleAccountStatements(w, r, codec, repository) {
			return
		}
		if handleAccountResources(w, r, codec, repository, refresh.AIModelQuotaLimiter) {
			return
		}
		if handleModerationAppeals(w, r, codec, repository, refresh) {
			return
		}
		if handleModerationReports(w, r, codec, repository, refresh) {
			return
		}
		if handleModerationDashboard(w, r, codec, repository, refresh) {
			return
		}
		if handleAIOperations(w, r, codec, repository, refresh) {
			return
		}
		if handleModerationUserQueue(w, r, codec, repository, refresh) {
			return
		}
		if handleModerationContentQueue(w, r, codec, repository, refresh) {
			return
		}
		if handleModerationPostActions(w, r, codec, repository, refresh) {
			return
		}
		if handleModerationUserActions(w, r, codec, repository, refresh) {
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/password-reset" && r.Method == http.MethodPost {
			passwordReset(w, r, repository, refresh.OTPAttemptLimiter)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/two-factor/challenges" && r.Method == http.MethodPost {
			completeTwoFactor(w, r, codec, repository, refresh, "")
			return
		}
		const challengesPrefix = "/api/v2/auth/two-factor/challenges/"
		if strings.HasPrefix(r.URL.EscapedPath(), challengesPrefix) && r.Method == http.MethodPost {
			id := strings.TrimPrefix(r.URL.EscapedPath(), challengesPrefix)
			if id == "" || strings.Contains(id, "/") {
				respond(w, 404, 40404, "API route not found", nil)
				return
			}
			completeTwoFactor(w, r, codec, repository, refresh, id)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/tokens/current" {
			switch r.Method {
			case http.MethodPatch:
				refreshCurrent(w, r, codec, repository, refresh)
			case http.MethodDelete:
				logoutCurrent(w, r, codec, repository)
			default:
				w.Header().Set("Allow", "PATCH, DELETE, OPTIONS")
				respond(w, 405, 40501, "Method not allowed", nil)
			}
			return
		}
		if r.URL.EscapedPath() == "/api/v2/auth/sessions" && r.Method == http.MethodGet {
			listSessions(w, r, codec, repository)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me" && r.Method == http.MethodPatch {
			updateSelfProfile(w, r, codec, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/two-factor/setup" && r.Method == http.MethodPost {
			manageFactor(w, r, codec, repository, refresh, "setup")
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/two-factor/confirm" && r.Method == http.MethodPost {
			manageFactor(w, r, codec, repository, refresh, "confirm")
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/two-factor" && r.Method == http.MethodDelete {
			manageFactor(w, r, codec, repository, refresh, "disable")
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me" && r.Method == http.MethodDelete {
			deleteAccount(w, r, codec, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/email" && r.Method == http.MethodPatch {
			changeEmail(w, r, codec, repository, refresh.OTPAttemptLimiter)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me" && r.Method == http.MethodGet {
			getSelfProfile(w, r, codec, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/settings" && r.Method == http.MethodGet {
			getUserSettings(w, r, codec, repository)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/users/me/settings" && r.Method == http.MethodPatch {
			patchUserSettings(w, r, codec, repository, refresh)
			return
		}
		if handleUserVisibility(w, r, codec, repository, refresh) {
			return
		}
		if handleUserFollow(w, r, codec, repository, refresh) {
			return
		}
		if r.URL.EscapedPath() == "/api/v2/notifications" && r.Method == http.MethodGet {
			listNotifications(w, r, codec, repository, refresh)
			return
		}
		if r.URL.EscapedPath() == "/api/v2/notifications/read-status" && r.Method == http.MethodPut {
			setNotificationBatchRead(w, r, codec, repository, refresh)
			return
		}
		if r.Method == http.MethodPut {
			parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/")
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "notifications" && parts[3] != "" && parts[4] == "restore-status" {
				setNotificationDeleted(w, r, codec, repository, refresh, parts[3], true)
				return
			}
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "notifications" && parts[3] != "" && parts[4] == "read-status" {
				setNotificationRead(w, r, codec, repository, refresh, parts[3])
				return
			}
		}
		if r.Method == http.MethodPost && r.URL.EscapedPath() == "/api/v2/recommendations/feedback" {
			writeRecommendationFeedback(w, r, codec, repository)
			return
		}
		if r.Method == http.MethodGet && (r.URL.EscapedPath() == "/api/v2/tags" || r.URL.EscapedPath() == "/api/v2/tags/trending") {
			listTags(w, r, codec, repository, r.URL.EscapedPath() == "/api/v2/tags/trending")
			return
		}
		if r.Method == http.MethodGet {
			parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/")
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "comments" {
				listPostComments(w, r, codec, repository, refresh, parts[3])
				return
			}
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "likes" {
				getPostLikers(w, r, codec, repository, refresh, parts[3])
				return
			}
			if len(parts) >= 5 && parts[0] == "api" && parts[1] == "v2" && parts[3] != "" && parts[4] == "analytics" {
				switch {
				case len(parts) == 5 && parts[2] == "posts":
					getContentAnalytics(w, r, codec, repository, parts[3], postAnalyticsKind)
					return
				case len(parts) == 5 && parts[2] == "users":
					getContentAnalytics(w, r, codec, repository, parts[3], userAnalyticsKind)
					return
				case len(parts) == 6 && parts[2] == "users" && parts[5] == "daily":
					getContentAnalytics(w, r, codec, repository, parts[3], dailyAnalyticsKind)
					return
				}
			}
		}
		if r.Method == http.MethodGet && (r.URL.EscapedPath() == "/api/v2/users" || r.URL.EscapedPath() == "/api/v2/users/recommendations") {
			listUserDiscovery(w, r, codec, repository, refresh, r.URL.EscapedPath() == "/api/v2/users/recommendations")
			return
		}
		if id, ok := publicProfileSegment(r.URL.EscapedPath()); ok && id != "me" && r.Method == http.MethodGet {
			getPublicProfile(w, r, codec, repository, refresh, id)
			return
		}
		if id, ok := postSegment(r.URL.EscapedPath()); ok && r.Method == http.MethodGet {
			getPostDetail(w, r, codec, repository, refresh, id)
			return
		}
		if id, ok := postSegment(r.URL.EscapedPath()); ok && r.Method == http.MethodDelete {
			deletePost(w, r, codec, repository, id)
			return
		}
		if id, ok := mediaSegment(r.URL.EscapedPath()); ok && r.Method == http.MethodDelete {
			deleteMedia(w, r, codec, repository, refresh, id)
			return
		}
		if id, ok := postSegment(r.URL.EscapedPath()); ok && (r.Method == http.MethodPatch || r.Method == http.MethodPut) {
			updatePost(w, r, codec, repository, refresh, id)
			return
		}
		if r.Method == http.MethodPost || r.Method == http.MethodDelete {
			if r.Method == http.MethodPost && r.URL.EscapedPath() == "/api/v2/posts" {
				createPost(w, r, codec, repository, refresh, "")
				return
			}
			parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/")
			if r.Method == http.MethodPost && len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "retweets" {
				createPost(w, r, codec, repository, refresh, parts[3])
				return
			}
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "comments" && parts[3] != "" && parts[4] == "likes" {
				setCommentLike(w, r, codec, repository, refresh, parts[3])
				return
			}
			if r.Method == http.MethodDelete && len(parts) == 4 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "comments" && parts[3] != "" {
				deletePostComment(w, r, codec, repository, parts[3])
				return
			}
			if r.Method == http.MethodPost && len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "comments" {
				createPostComment(w, r, codec, repository, refresh, parts[3])
				return
			}
			if r.Method == http.MethodDelete && len(parts) == 4 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "notifications" && parts[3] != "" {
				setNotificationDeleted(w, r, codec, repository, refresh, parts[3], false)
				return
			}
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "bookmarks" {
				setPostBookmark(w, r, codec, repository, parts[3])
				return
			}
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "likes" && r.Method == http.MethodDelete {
				removePostLike(w, r, codec, repository, parts[3])
				return
			}
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[2] == "posts" && parts[3] != "" && parts[4] == "likes" && r.Method == http.MethodPost {
				addPostLike(w, r, codec, repository, refresh, parts[3])
				return
			}
		}
		if r.Method == http.MethodGet {
			mode, found := map[string]string{"/api/v2/posts": "all", "/api/v2/posts/trending": "trending", "/api/v2/users/me/posts": "me", "/api/v2/users/me/bookmarks": "bookmarks", "/api/v2/users/me/likes": "likes"}[r.URL.EscapedPath()]
			if found {
				listPosts(w, r, codec, repository, refresh, mode, "")
				return
			}
			parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/")
			if len(parts) == 5 && parts[0] == "api" && parts[1] == "v2" && parts[3] != "" {
				if parts[2] == "tags" && parts[4] == "analytics" {
					tagAnalytics(w, r, codec, repository, parts[3])
					return
				}
				mode := ""
				switch {
				case parts[2] == "users" && parts[4] == "posts":
					mode = "user"
				case parts[2] == "tags" && parts[4] == "posts":
					mode = "tag"
				case parts[2] == "posts" && parts[4] == "replies":
					mode = "replies"
				case parts[2] == "posts" && parts[4] == "retweets":
					mode = "retweets"
				}
				if mode != "" {
					listPosts(w, r, codec, repository, refresh, mode, parts[3])
					return
				}
			}
		}
		// 8. 兜底匹配会话吊销路由 DELETE /api/v2/auth/sessions/{id|others}；未匹配路径统一返回 404。
		const prefix = "/api/v2/auth/sessions/"
		path := r.URL.EscapedPath()
		if !strings.HasPrefix(path, prefix) || strings.TrimPrefix(path, prefix) == "" || strings.Contains(strings.TrimPrefix(path, prefix), "/") {
			respond(w, 404, 40404, "API route not found", nil)
			return
		}
		if r.Method != http.MethodDelete {
			w.Header().Set("Allow", "DELETE, OPTIONS")
			respond(w, 405, 40501, "Method not allowed", nil)
			return
		}
		token := accessToken(r)
		if token == "" {
			respond(w, 401, 40101, "请先登录", nil)
			return
		}
		claims, err := codec.Verify(token, auth.Access)
		if err != nil {
			respond(w, 401, 40101, "Token无效或已过期", nil)
			return
		}
		affected, err := repository.Touch(r.Context(), claims)
		if err != nil || affected != 1 {
			respond(w, 401, 40101, "Token无效或已过期", nil)
			return
		}
		id := strings.TrimPrefix(path, prefix)
		// 特殊标识 others 表示保留当前会话并吊销其他所有设备会话。
		if id == "others" {
			n, err := repository.RevokeOthers(r.Context(), claims.UserID, claims.SessionID)
			if err != nil {
				respond(w, 500, 50001, "服务器内部错误", nil)
				return
			}
			respond(w, 200, 200, "other sessions revoked", map[string]int64{"revoked_count": n})
			return
		}
		n, err := repository.Revoke(r.Context(), claims.UserID, id)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		if n == 0 {
			respond(w, 404, 40401, "会话不存在", nil)
			return
		}
		// 若吊销的是当前请求自身所在会话，顺带下发失效 Cookie 清理浏览器凭证。
		if id == claims.SessionID {
			for _, name := range []string{"access_token", "refresh_token"} {
				http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: "/", MaxAge: -1})
			}
		}
		respond(w, 200, 200, "session revoked", nil)
	})
}

var bearerPrefix = regexp.MustCompile(`(?i)^Bearer\s+`)

// accessToken 提取请求中的 Access Token：优先读取 access_token Cookie（并反转义），其次剥离 Authorization 的 Bearer 前缀。
func accessToken(r *http.Request) string {
	if c, err := r.Cookie("access_token"); err == nil && c.Value != "" {
		value, err := url.PathUnescape(c.Value)
		if err == nil {
			return value
		}
		return c.Value
	}
	return strings.TrimSpace(bearerPrefix.ReplaceAllString(r.Header.Get("Authorization"), ""))
}

// respond 输出统一格式的 JSON API 响应；若状态码为错误且底层 ResponseWriter 接管了定制错误协议则优先委托写入。
func respond(w http.ResponseWriter, status, code int, message string, data interface{}) {
	if status >= http.StatusBadRequest {
		if transport, ok := w.(bookmarkJSONWriter); ok {
			transport.writeError(status, code, message)
			return
		}
		if v2, ok := w.(interface{ writeV2Error(int, int, string) }); ok {
			v2.writeV2Error(status, code, message)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Code    int         `json:"code"`
		Message string      `json:"message"`
		Data    interface{} `json:"data"`
		Meta    interface{} `json:"meta"`
	}{code, message, data, nil})
}

const allowedHeaders = "authorization,content-type,accept,origin,x-requested-with,x-request-id,x-client-platform,x-client-route,x-client-component,x-client-source,x-client-referer,x-device-fingerprint,x-device-info"
const allowedMethods = "GET,POST,PUT,PATCH,DELETE,OPTIONS"

// normalizeOrigin 严格校验 CORS Origin 的规范形式（仅允许小写 http/https 源，拒绝路径、查询串、默认端口与畸形端口）。
func normalizeOrigin(origin string) string {
	u, e := url.Parse(origin)
	if e != nil || u == nil || u.User != nil || strings.ContainsAny(origin, "?#") || u.Path != "" || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || strings.HasSuffix(u.Host, ":") || origin != strings.TrimSpace(origin) {
		return ""
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
			return ""
		}
	}
	if u.Host != strings.ToLower(u.Host) || strings.Contains(u.Host, ":80") && u.Scheme == "http" && u.Port() == "80" || u.Scheme == "https" && u.Port() == "443" {
		return ""
	}
	return origin
}

// allows 判断给定 Origin 是否满足配置白名单或（启用 Localhost 时）属于本机环回地址。
func (p CorsPolicy) allows(origin string) bool {
	if normalizeOrigin(origin) == "" {
		return false
	}
	for _, v := range p.Origins {
		if origin == v {
			return true
		}
	}
	if !p.Localhost {
		return false
	}
	u, _ := url.Parse(origin)
	host := u.Hostname()
	return host == "localhost" || host == "::1" || regexp.MustCompile(`^127(?:\.\d{1,3}){3}$`).MatchString(host)
}

// preflight 处理跨域响应头注入与 OPTIONS 预检应答。
// 根据路径类别动态调整允许方法、请求头与暴露头（如 API 限流头、媒体 Range 头及知识文档能力头）；
// 若请求为 OPTIONS 则直接写回 204/403 并返回 true 终止后续路由分发。
func preflight(w http.ResponseWriter, r *http.Request, p CorsPolicy) bool {
	w.Header().Add("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
	methods, headersAllowed := allowedMethods, allowedHeaders
	exposedHeaders := "content-length,content-type,Retry-After," + observabilityPolicy.RequestIDHeader
	path := r.URL.EscapedPath()
	// /api/v2/ 响应额外暴露标准限流配额响应头。
	if strings.HasPrefix(path, "/api/v2/") {
		exposedHeaders += ",RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset"
	}
	// 公开存储与私有媒体只读路径收敛为 GET/HEAD/OPTIONS，并允许 Range 断点续传。
	_, privateMedia := privateMediaContentSegment(path)
	publicStorage := strings.HasPrefix(path, "/storage/") && len(path) > len("/storage/")
	if privateMedia || publicStorage {
		methods = "GET,HEAD,OPTIONS"
		headersAllowed += ",range"
		exposedHeaders += ",Content-Range,Accept-Ranges"
	}
	if privateMedia {
		exposedHeaders += ",Content-Disposition"
	}
	origin := r.Header.Get("Origin")
	valid := p.allows(origin)
	// 预检阶段逐一校验客户端声明的目标方法与自定义请求头均落在白名单内。
	method, hasMethod := r.Header["Access-Control-Request-Method"]
	if r.Method == http.MethodOptions && hasMethod && (len(method) == 0 || !contains(strings.Split(methods, ","), method[0])) {
		valid = false
	}
	if r.Method == http.MethodOptions && len(method) == 1 && allowsKnowledgeDocumentPreflight(path, method[0]) {
		headersAllowed += "," + strings.ToLower(knowledgeDocCapabilityHeader)
	}
	requested, hasHeaders := r.Header["Access-Control-Request-Headers"]
	headers := []string{}
	if r.Method == http.MethodOptions && hasHeaders {
		raw := ""
		if len(requested) > 0 {
			raw = requested[0]
		}
		for _, h := range strings.Split(raw, ",") {
			h = strings.ToLower(strings.TrimSpace(h))
			if !contains(strings.Split(headersAllowed, ","), h) {
				valid = false
			}
			if !contains(headers, h) {
				headers = append(headers, h)
			}
		}
	}
	if valid {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Set("Access-Control-Allow-Methods", methods)
		h := headersAllowed
		if len(headers) > 0 {
			h = strings.Join(headers, ",")
		}
		w.Header().Set("Access-Control-Allow-Headers", h)
		w.Header().Set("Access-Control-Expose-Headers", exposedHeaders)
		w.Header().Set("Access-Control-Max-Age", "86400")
	}
	if r.Method == http.MethodOptions {
		// 非跨域（无 Origin）或通过白名单校验的预检返回 204；非法来源拒绝为 403。
		if origin == "" || valid {
			w.WriteHeader(204)
		} else {
			respond(w, 403, 40301, "Forbidden", nil)
		}
		return true
	}
	return false
}

// contains 判断字符串切片中是否存在精确匹配的目标值。
func contains(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}
