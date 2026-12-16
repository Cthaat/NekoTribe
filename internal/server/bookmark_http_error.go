// bookmark_http_error.go 定义书签收藏夹接口专用的 HTTP 错误响应写入器，
// 用于配合通用 respond/interactionActor 将错误输出为包含 error/url/statusCode 及嵌套业务 data 的统一 JSON 信封。
package server

import (
	"encoding/json"
	"net/http"
)

// bookmarkJSONWriter 包装 http.ResponseWriter 并携带当前请求路径，实现自定义错误格式钩子 writeError。
type bookmarkJSONWriter struct {
	http.ResponseWriter
	path string
}

// writeError 以 `private, no-store` 与 UTF-8 JSON 格式输出兼容 Nuxt/客户端错误解析器的结构化错误响应。
func (w bookmarkJSONWriter) writeError(status, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": true, "url": w.path, "statusCode": status, "statusMessage": message, "message": message,
		"data": map[string]any{"code": code, "message": message, "data": nil, "meta": nil},
	})
}
