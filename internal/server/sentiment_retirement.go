// sentiment_retirement.go 实现已下线情感分析（Sentiment）接口的兼容拦截与退役响应。
// 基于嵌入式契约对配置查询返回静态禁用配置，对已知退役端点返回 410 Gone，避免旧客户端收到误导性错误。
package server

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// sentimentRetirement 在包初始化阶段解析情感分析退役策略（路由前缀、配置静态载荷及退役端点清单）。
var sentimentRetirement = func() struct {
	Prefix, ConfigMessage, RetiredMessage string
	Config                                json.RawMessage
	Operations                            []struct{ Method, Path string }
} {
	var policy struct {
		Prefix, ConfigMessage, RetiredMessage string
		Config                                json.RawMessage
		Operations                            []struct{ Method, Path string }
	}
	if err := json.Unmarshal(contracts.SentimentRetirement, &policy); err != nil || policy.Prefix == "" {
		panic("invalid sentiment retirement contract")
	}
	return policy
}()

// handleRetiredSentiment 拦截命中情感分析路由前缀的请求；若不属于该前缀返回 false 交由后续路由处理。
func handleRetiredSentiment(w http.ResponseWriter, r *http.Request) bool {
	policy := sentimentRetirement
	path := strings.TrimRight(r.URL.EscapedPath(), "/")
	if path != policy.Prefix && !strings.HasPrefix(path, policy.Prefix+"/") {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	// 保留 GET /config 返回静态 200 载荷，供前端优雅感知功能已下线。
	if r.Method == http.MethodGet && path == policy.Prefix+"/config" {
		respond(w, 200, 200, policy.ConfigMessage, policy.Config)
		return true
	}
	// 按方法与路径段（支持 {param} 占位符）匹配契约中的退役端点，命中则返回 410 Gone。
	relative := strings.TrimPrefix(path, policy.Prefix+"/")
	segments := strings.Split(relative, "/")
	for _, operation := range policy.Operations {
		if operation.Method != r.Method {
			continue
		}
		pattern := strings.Split(operation.Path, "/")
		if len(pattern) != len(segments) {
			continue
		}
		match := true
		for index, part := range pattern {
			if part != segments[index] && !(strings.HasPrefix(part, "{") && strings.HasSuffix(part, "}") && segments[index] != "") {
				match = false
				break
			}
		}
		if match {
			respond(w, http.StatusGone, 41001, policy.RetiredMessage, nil)
			return true
		}
	}
	// 属于退役前缀但未登记在操作清单中的路径按未找到处理。
	respond(w, 404, 40404, "API route not found", nil)
	return true
}
