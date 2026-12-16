// 本文件实现 AI 推理响应的流式增量读取，兼容 OpenAI-compatible 的 SSE（data: 事件帧）和 Ollama 的 NDJSON 行协议。
// 上游由 Transport.InferWithImages 在无工具调用且注册了 DeltaListener 时调用；
// 流读取过程实时派发文本增量，并在收到显式结束标记后将累积文本组装回完整响应 JSON，复用 normalizeTransport 执行最终校验。
package ai

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
)

// streamFrameLimit 限制单个流式数据帧或单行的最大字节数（64 KiB），防止畸形长行耗尽内存。
const streamFrameLimit = 65536

// deltaListenerKey 为 context 注入流式增量监听器的私有键类型。
type deltaListenerKey struct{}

// DeltaListener 在每次收到非空模型文本增量时被同步调用；返回非 nil 错误会立即取消本次推理流。
type DeltaListener func(string) error

// WithStreamDeltas 将流式增量回调函数绑定到上下文，供 Transport.InferWithImages 自动启用流式传输。
func WithStreamDeltas(ctx context.Context, listener DeltaListener) context.Context {
	return context.WithValue(ctx, deltaListenerKey{}, listener)
}

// readProviderStream 按适配器协议解析上游流式响应体，实时触发 emit 回调并在确认流完整结束后返回归一化结果。
func readProviderStream(body io.Reader, selection Selection, structured bool, emit DeltaListener) (InferenceResult, error) {
	openai := selection.Adapter == "openai-compatible"
	// 使用 LimitedReader 对整条响应流施加 transportLimit 硬上限，同时通过 Scanner 缓冲上限约束单帧体积。
	limited := &io.LimitedReader{R: body, N: transportLimit + 1}
	scanner := bufio.NewScanner(limited)
	scanner.Buffer(make([]byte, 4096), streamFrameLimit+2)
	var text, frame strings.Builder
	var reason, usage any
	var final map[string]any
	terminal := false
	// record 处理单个完整事件载荷（OpenAI 一个 SSE data 块或 Ollama 一行 JSON），提取增量文本并记录结束信号。
	record := func(payload string) error {
		if openai && payload == "[DONE]" {
			terminal = true
			return nil
		}
		var response map[string]any
		if json.Unmarshal([]byte(payload), &response) != nil {
			return ErrInvalidProviderResponse
		}
		var fragment map[string]any
		if openai {
			if response["usage"] != nil {
				usage = response["usage"]
			}
			choices, ok := response["choices"].([]any)
			if !ok {
				return ErrInvalidProviderResponse
			}
			// OpenAI 兼容实现可能在末尾发送 choices 为空的纯 usage 统计帧，此处安全跳过。
			if len(choices) == 0 {
				return nil
			}
			choice, ok := choices[0].(map[string]any)
			if !ok || choice["index"] != float64(0) {
				return ErrInvalidProviderResponse
			}
			fragment, _ = choice["delta"].(map[string]any)
			if choice["finish_reason"] != nil {
				reason = choice["finish_reason"]
			}
		} else {
			fragment, _ = response["message"].(map[string]any)
			if response["done"] == true {
				terminal, final = true, response
			}
		}
		// 流式模式不允许夹带 tool_calls，若上游违背契约直接判定响应非法。
		if fragment == nil || fragment["tool_calls"] != nil {
			return ErrInvalidProviderResponse
		}
		if delta, _ := fragment["content"].(string); delta != "" {
			text.WriteString(delta)
			// 回调失败（如客户端断开或上游取消）视为调用方取消，立即终止流读取。
			if emit(delta) != nil {
				return ErrCancelled
			}
		}
		return nil
	}
	// 主循环按协议拆分帧：Ollama 每行即一帧，OpenAI 兼容端按 SSE 规范拼接多行 data: 并在空行提交。
	for !terminal && scanner.Scan() {
		line := scanner.Text()
		if len(line) > streamFrameLimit || limited.N == 0 {
			return InferenceResult{}, ErrResponseTooLarge
		}
		if !openai {
			if strings.TrimSpace(line) != "" {
				if err := record(line); err != nil {
					return InferenceResult{}, err
				}
			}
		} else if data, ok := strings.CutPrefix(line, "data:"); ok {
			if frame.Len()+len(line)+1 > streamFrameLimit {
				return InferenceResult{}, ErrResponseTooLarge
			}
			frame.WriteString(strings.TrimPrefix(data, " "))
			frame.WriteByte('\n')
		} else if line == "" && frame.Len() > 0 {
			if err := record(strings.TrimSuffix(frame.String(), "\n")); err != nil {
				return InferenceResult{}, err
			}
			frame.Reset()
		}
	}
	if err := scanner.Err(); err != nil {
		if errors.Is(err, bufio.ErrTooLong) {
			return InferenceResult{}, ErrResponseTooLarge
		}
		return InferenceResult{}, ErrProviderUnavailable
	}
	// 兼容流在 EOF 前省略最后一个空行的 OpenAI SSE 实现，补刷残余帧。
	if openai && !terminal && frame.Len() > 0 {
		if err := record(strings.TrimSuffix(frame.String(), "\n")); err != nil {
			return InferenceResult{}, err
		}
	}
	// 未收到显式结束标记说明上游连接被半途截断，拒绝按正常结果返回。
	if !terminal {
		return InferenceResult{}, ErrInvalidProviderResponse
	}
	// 将流式累积内容回填为完整响应结构，复用 normalizeTransport 统一执行结构化输出、用量与空正文校验。
	message := map[string]any{"role": "assistant", "content": text.String()}
	if openai {
		final = map[string]any{"choices": []any{map[string]any{
			"index": 0, "finish_reason": reason, "message": message,
		}}, "usage": usage}
	} else {
		final["message"] = message
	}
	encoded, err := json.Marshal(final)
	if err != nil {
		return InferenceResult{}, ErrInvalidProviderResponse
	}
	return normalizeTransport(selection, encoded, nil, structured)
}
