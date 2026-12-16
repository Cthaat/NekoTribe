// ai_stream_response.go 提供 AI 流式生成接口的 Server-Sent Events（SSE）响应封装。
// 通过拦截标准 http.ResponseWriter，使上层业务处理函数可以继续复用原有的 JSON 响应写入逻辑：
// 流启动前的 4xx/5xx 错误按普通 HTTP JSON 返回，流启动后则自动转为 delta / done / failed 事件帧。
package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"strings"
)

// wantsAIEventStream 检查请求 Accept 头是否协商接受 text/event-stream（且权重 q 不为 0）。
func wantsAIEventStream(r *http.Request) bool {
	for _, value := range strings.Split(r.Header.Get("Accept"), ",") {
		kind, params, _ := mime.ParseMediaType(strings.TrimSpace(value))
		if kind == "text/event-stream" && params["q"] != "0" {
			return true
		}
	}
	return false
}

// aiStreamResponse 包装底层 http.ResponseWriter，管理 SSE 流启动状态与延迟状态码转换。
// A generation handler retains its existing JSON responder. After the stream
// starts, that response becomes the final SSE event instead of a second status.
type aiStreamResponse struct {
	http.ResponseWriter
	started bool
	status  int
}

// start 幂等地写入 SSE 必需响应头（禁用缓存与反向代理缓冲）并发送 200 状态码，正式开启事件流。
func (w *aiStreamResponse) start() {
	if w.started {
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.ResponseWriter.WriteHeader(http.StatusOK)
	w.started = true
}

// send 发送单个命名 SSE 事件帧并立即刷新底层缓冲，确保前端实时接收增量数据。
func (w *aiStreamResponse) send(event string, data []byte) error {
	w.start()
	if _, err := fmt.Fprintf(w.ResponseWriter, "event: %s\ndata: %s\n\n", event, data); err != nil {
		return err
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

// delta 将增量生成的文本片段编码为 JSON 对象并通过 "delta" SSE 事件推送。
func (w *aiStreamResponse) delta(text string) error {
	data, err := json.Marshal(struct {
		Text string `json:"text"`
	}{text})
	if err != nil {
		return err
	}
	return w.send("delta", data)
}

// WriteHeader 记录业务层状态码；若尚未开启 SSE 流且为 4xx/5xx 错误，则直接透传原始 HTTP 错误状态。
func (w *aiStreamResponse) WriteHeader(status int) {
	w.status = status
	if !w.started && status >= 400 {
		w.ResponseWriter.WriteHeader(status)
	}
}

// Write 截获业务层最终 JSON 响应体：流未启动的错误直接透传，
// 其余情况统一封装为终结 SSE 事件（成功发 "done"，错误发 "failed"）。
func (w *aiStreamResponse) Write(data []byte) (int, error) {
	if !w.started && w.status >= 400 {
		return w.ResponseWriter.Write(data)
	}
	event := "done"
	if w.status >= 400 {
		event = "failed"
	}
	if err := w.send(event, bytes.TrimSpace(data)); err != nil {
		return 0, err
	}
	return len(data), nil
}
