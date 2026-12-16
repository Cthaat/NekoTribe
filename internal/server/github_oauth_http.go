// 本文件实现 GitHub OAuth 登录与账号绑定相关的 HTTP 路由、参数校验、回调响应及错误映射。
// 覆盖流程发起（begin）、结果轮询/完成（complete）、绑定查询/解绑（read/remove）以及浏览器回调（callback）。
// 所有接口均禁止缓存，回调端点附加严格安全响应头并在脱离请求取消信号后持久化回调结果。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// githubOAuthOperation 描述从 HTTP 方法与路径解析出的 OAuth 操作意图、业务用途（登录或绑定）及流程 ID。
type githubOAuthOperation struct{ action, purpose, flowID string }

// githubOAuthPath 将 HTTP 方法和转义路径路由到具体的 GitHub OAuth 操作；未命中时返回零值。
func githubOAuthPath(method, path string) githubOAuthOperation {
	switch method {
	case http.MethodGet:
		switch path {
		case githubCallbackPath:
			return githubOAuthOperation{action: "callback"}
		case githubLinkPath:
			return githubOAuthOperation{action: "read", purpose: githubLinkPurpose}
		}
	case http.MethodDelete:
		if path == githubLinkPath {
			return githubOAuthOperation{action: "remove", purpose: githubLinkPurpose}
		}
	case http.MethodPost:
		switch path {
		case githubLoginFlows:
			return githubOAuthOperation{action: "begin", purpose: githubLoginPurpose}
		case githubLinkFlows:
			return githubOAuthOperation{action: "begin", purpose: githubLinkPurpose}
		}
		// 匹配形如 "<prefix>/<flowID>/complete" 的单段流程完成端点，避免多级路径绕过。
		for _, flow := range []struct{ prefix, purpose string }{{githubLoginFlows, githubLoginPurpose}, {githubLinkFlows, githubLinkPurpose}} {
			tail, ok := strings.CutPrefix(path, flow.prefix+"/")
			id, complete := strings.CutSuffix(tail, "/complete")
			if ok && complete && !strings.Contains(id, "/") {
				return githubOAuthOperation{action: "complete", purpose: flow.purpose, flowID: id}
			}
		}
	}
	return githubOAuthOperation{}
}

// readGitHubCompletion 校验完成流程的 flowID 与 JSON 请求体（限制 4096 字节）：
// 必须包含合法 nonce 格式的 flow_key，且仅登录流程允许附加布尔字段 remember_me，拒绝其他未知字段。
func readGitHubCompletion(r *http.Request, op githubOAuthOperation) (key string, remember bool, err error) {
	if !validGitHubNonce(op.flowID) {
		return "", false, errGitHubInvalid
	}
	const maxBytes = 4096
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	var body map[string]json.RawMessage
	if err != nil || len(raw) > maxBytes || json.Unmarshal(raw, &body) != nil ||
		json.Unmarshal(body["flow_key"], &key) != nil || !validGitHubNonce(key) {
		return "", false, errGitHubInvalid
	}
	for name, value := range body {
		if name == "flow_key" {
			continue
		}
		var flag *bool
		if op.purpose != githubLoginPurpose || name != "remember_me" ||
			json.Unmarshal(value, &flag) != nil || flag == nil {
			return "", false, errGitHubInvalid
		}
		remember = *flag
	}
	return key, remember, nil
}

// gitHubOAuthError 将 GitHub OAuth 领域的哨兵错误统一映射为 HTTP 状态码与业务错误码响应。
func gitHubOAuthError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errGitHubInvalid):
		respond(w, 400, 40001, "GitHub 授权参数错误", nil)
	case errors.Is(err, errGitHubUnverified):
		respond(w, 401, 40101, githubOAuthStale, nil)
	case errors.Is(err, errPasskeyOwner):
		respond(w, 403, 40301, "账号不可用", nil)
	case errors.Is(err, errGitHubMissing):
		respond(w, 404, 40401, "GitHub 绑定不存在", nil)
	case errors.Is(err, errGitHubConflict):
		respond(w, 409, 40901, "GitHub 绑定冲突", nil)
	case errors.Is(err, errPasskeyLast):
		respond(w, 409, 40901, "必须保留至少一种登录方式", nil)
	default:
		respond(w, 503, 50301, "GitHub 授权暂不可用", nil)
	}
}

// githubOAuthRoute 作为主路由分发器的一部分接管所有 GitHub OAuth 端点；返回 false 表示路径不匹配。
func githubOAuthRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	op := githubOAuthPath(r.Method, r.URL.EscapedPath())
	if op.action == "" {
		return false
	}
	// OAuth 流程密钥与授权状态不可被浏览器或代理缓存。
	w.Header().Set("Cache-Control", "private, no-store")
	store, ok := repo.(githubOAuthStore)
	if op.action == "callback" {
		githubOAuthCallback(w, r, store, config.githubOAuth)
		return true
	}
	owner := githubFlowOwner{purpose: op.purpose}
	// 账号绑定相关操作（发起/完成/查看/解绑）必须依托当前已验证的活跃会话。
	if owner.purpose == githubLinkPurpose {
		claims, ok := passkeySession(w, r, codec, repo)
		if !ok {
			return true
		}
		owner.claims = claims
	}
	var key string
	var remember bool
	if op.action == "complete" {
		var err error
		key, remember, err = readGitHubCompletion(r, op)
		if err != nil {
			gitHubOAuthError(w, err)
			return true
		}
	}
	// begin 与 complete 依赖 GitHub OAuth 提供方配置，缺失时统一返回 503 服务不可用。
	if !ok || (op.action == "begin" || op.action == "complete") && config.githubOAuth == nil {
		gitHubOAuthError(w, errGitHubUnavailable)
		return true
	}
	ctx := r.Context()
	db, err := store.openGitHubOAuth(ctx)
	if err != nil {
		gitHubOAuthError(w, err)
		return true
	}
	switch op.action {
	case "begin":
		flow, err := newGitHubFlowSecrets()
		if err == nil {
			err = db.begin(ctx, owner, flow)
		}
		if err != nil {
			gitHubOAuthError(w, err)
		} else {
			respond(w, 200, 200, "success", config.githubOAuth.authorization(flow))
		}
	case "complete":
		githubOAuthComplete(w, r, codec, repo, db, config, owner, op.flowID, key, remember)
	case "read":
		link, err := db.linkForUser(ctx, owner.claims.UserID)
		if err != nil {
			gitHubOAuthError(w, err)
		} else {
			respond(w, 200, 200, "success", struct {
				Link *githubOAuthLink `json:"link"`
			}{Link: link})
		}
	case "remove":
		if err := db.unlink(ctx, owner.claims); err != nil {
			gitHubOAuthError(w, err)
		} else {
			respond(w, 200, 200, "success", nil)
		}
	}
	return true
}

// githubOAuthComplete 执行流程完成阶段：
// 回调尚未结束时返回 pending 供客户端轮询；已验证后按用途写入绑定关系或完成主登录并签发令牌。
func githubOAuthComplete(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository,
	db githubOAuthPersistence, config RefreshConfig, owner githubFlowOwner, flowID, key string, remember bool) {
	ctx := r.Context()
	id, pending, err := db.complete(ctx, owner, flowID, key)
	if err != nil {
		gitHubOAuthError(w, err)
		return
	}
	if pending {
		respond(w, 200, 200, "success", map[string]string{"status": "pending"})
		return
	}
	if owner.purpose == githubLinkPurpose {
		link, err := db.link(ctx, owner.claims, id)
		if err != nil {
			gitHubOAuthError(w, err)
			return
		}
		respond(w, 200, 200, "success", struct {
			Status string           `json:"status"`
			Link   *githubOAuthLink `json:"link"`
		}{"completed", link})
		return
	}
	// 登录流程：反查绑定账号并复用主登录完成逻辑签发访问/刷新凭证。
	login, ok := repo.(LoginRepository)
	if !ok {
		gitHubOAuthError(w, errGitHubUnavailable)
		return
	}
	user, err := db.loginAccount(ctx, id)
	if err != nil {
		gitHubOAuthError(w, err)
		return
	}
	finishPrimaryLogin(w, r, codec, login, user, user.Username, githubOAuthStale, remember, config,
		func(w http.ResponseWriter, message string, data any) {
			respond(w, 200, 200, message, struct {
				Status string `json:"status"`
				Login  any    `json:"login"`
			}{"completed", data})
		})
}

// githubCallbackHTML 是浏览器完成 GitHub 授权跳转后展示的极简静态提示页，不包含任何脚本或敏感状态。
const githubCallbackHTML = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>NekoTribe</title><main><h1>返回 NekoTribe</h1><p>请在原来的应用或标签页查看授权结果。</p><p>Return to NekoTribe to see the authorization result.</p></main></html>`

// githubOAuthCallback 处理 GitHub 浏览器回调，设置防引用泄漏与严格 CSP 响应头后返回静态提示页。
func githubOAuthCallback(w http.ResponseWriter, r *http.Request, store githubOAuthStore, provider *githubOAuthProvider) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(githubOAuthCallbackStatus(r, store, provider))
	_, _ = io.WriteString(w, githubCallbackHTML)
}

// githubOAuthCallbackStatus 校验回调查询参数、原子认领 OAuth 流程并向 GitHub 换取用户身份，
// 最终返回对应 HTTP 状态码；无论用户拒绝还是换取失败，均会将消费结果写回数据库。
func githubOAuthCallbackStatus(r *http.Request, store githubOAuthStore, provider *githubOAuthProvider) int {
	if len(r.URL.RawQuery) > 8192 {
		return http.StatusBadRequest
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query["state"]) != 1 || !validGitHubNonce(query.Get("state")) {
		return http.StatusBadRequest
	}
	// error（用户拒绝授权）与 code（授权码）必须互斥出现且各自满足单一值格式约束。
	code, denied := query.Get("code"), query.Has("error")
	if denied && (len(query["error"]) != 1 || query.Get("error") == "") ||
		!denied && (len(query["code"]) != 1 || !githubCodePattern.MatchString(code)) {
		return http.StatusBadRequest
	}
	if store == nil || provider == nil {
		return http.StatusServiceUnavailable
	}
	ctx := r.Context()
	db, err := store.openGitHubOAuth(ctx)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	// 依据 state 哈希原子锁定并认领回调流程，防止重放或并发重复回调。
	claim, err := db.claimCallback(ctx, query.Get("state"))
	if errors.Is(err, errGitHubUnverified) {
		return http.StatusUnauthorized
	}
	if err != nil {
		return http.StatusServiceUnavailable
	}
	status := http.StatusOK
	var id githubIdentity
	switch {
	case denied:
		status = http.StatusUnauthorized
	case !validGitHubNonce(claim.verifier):
		status = http.StatusUnauthorized
	default:
		// 使用 PKCE verifier 向 GitHub 换取 access token 并拉取稳定的 GitHub 用户身份。
		id, err = provider.identity(ctx, code, claim.verifier)
		if err != nil {
			status = http.StatusUnauthorized
		}
	}
	// Record the consumed callback outcome even when the browser has gone away.
	// 使用脱离请求取消信号的 3 秒独立超时上下文落盘结果，避免浏览器提前关闭导致流程滞留在 checking 状态。
	finishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := db.finishCallback(finishCtx, claim.flowID, id); errors.Is(err, errGitHubUnverified) {
		return http.StatusUnauthorized
	} else if err != nil {
		return http.StatusServiceUnavailable
	}
	return status
}
