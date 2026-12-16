// 本文件实现面向 Ollama 与 OpenAI-compatible 上游模型的底层 HTTP 推理传输层。
// 核心流程：校验并编码统一推理请求（支持多轮工具历史、结构化输出与多模态视觉图片）-> 解析服务端凭据 ->
// 通过强制 HTTP/1、禁重定向、禁自动重试的单次 POST 请求访问上游 -> 将流式或完整响应归一化为 InferenceResult。
// 关键不变量：本层绝不执行工具调用，不承诺完整 JSON Schema 校验，并对负载体积、JSON 嵌套深度及 UTF-16 代理对转义实施硬上限。
package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// 传输层对外暴露的稳定哨兵错误码，统一隐藏上游 HTTP 细节与敏感凭证信息。
var (
	ErrInvalidRequest          = errors.New("INVALID_REQUEST")
	ErrMissingCredential       = errors.New("MISSING_CREDENTIAL")
	ErrProviderUnavailable     = errors.New("PROVIDER_UNAVAILABLE")
	ErrProviderRejected        = errors.New("PROVIDER_REJECTED")
	ErrInvalidProviderResponse = errors.New("INVALID_PROVIDER_RESPONSE")
	ErrResponseTooLarge        = errors.New("RESPONSE_TOO_LARGE")
	ErrTimeout                 = errors.New("TIMEOUT")
	ErrCancelled               = errors.New("CANCELLED")
)

// transportLimit 限制纯文本请求与非流式响应体的最大字节数（1 MiB）。
const transportLimit = 1048576

// toolName 约束工具函数名仅由字母、数字和下划线组成，首字符不可为数字，长度不超过 64。
var toolName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

// ToolProposal 表示模型在一次推理中提议调用的单个函数及其解析后的参数对象。
type ToolProposal struct {
	ID        string         `json:"id"`
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments"`
}

// InferenceUsage 记录上游返回的输入/输出 token 消耗统计；上游未上报时对应指针为 nil。
type InferenceUsage struct {
	InputTokens  *int64 `json:"inputTokens"`
	OutputTokens *int64 `json:"outputTokens"`
}

// InferenceResult 是屏蔽不同上游适配器差异后的统一推理结果结构。
type InferenceResult struct {
	Text         string         `json:"text"`
	ToolCalls    []ToolProposal `json:"toolCalls"`
	FinishReason string         `json:"finishReason"`
	Usage        InferenceUsage `json:"usage"`
}

// Transport 封装独占的 HTTP 客户端与凭据解析器，确保调用方无法绕过重定向、压缩和协议策略。
// Transport owns its HTTP client; callers cannot bypass redirect/encoding policy.
type Transport struct {
	resolver func(string) (string, error)
	timeout  time.Duration
	client   *http.Client
}

// CloseIdleConnections 释放连接池中的空闲套接字，不影响正在进行中的推理请求。
// CloseIdleConnections releases the transport's pooled sockets without interrupting in-flight calls.
func (t *Transport) CloseIdleConnections() { t.client.CloseIdleConnections() }

// NewTransport 创建 AI 推理传输客户端，可选指定单次请求超时（毫秒，默认 30000，允许范围 1~300000）。
func NewTransport(resolver func(string) (string, error), timeoutMs ...int) (*Transport, error) {
	timeout := 30000
	if len(timeoutMs) > 1 {
		return nil, ErrInvalidRequest
	}
	if len(timeoutMs) == 1 {
		timeout = timeoutMs[0]
	}
	if timeout < 1 || timeout > 300000 {
		return nil, ErrInvalidRequest
	}
	// 强制仅启用 HTTP/1 并禁用透明压缩与自动重定向，避免 HTTP/2 静默重放 POST、压缩炸弹及凭证随重定向泄漏。
	// HTTP/2 can replay a POST after REFUSED_STREAM/GOAWAY internally. Keep
	// this component on HTTP/1 and disable replay of its nonempty request body.
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		Protocols:             protocols,
		DisableCompression:    true,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
	return &Transport{resolver: resolver, timeout: time.Duration(timeout) * time.Millisecond, client: &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

// boundedJSON 在反序列化前校验 UTF-8、UTF-16 代理对转义及容器最大嵌套深度，防止恶意深层 JSON 引发栈/内存风险。
// boundedJSON checks nesting and UTF-8 before the JSON parser and accepts only a
// single complete JSON document. Scalars do not contribute to container depth.
func boundedJSON(data []byte, maxDepth int) (any, bool) {
	if !utf8.Valid(data) || !scalarJSONEscapes(data) {
		return nil, false
	}
	depth := 0
	quoted := false
	escaped := false
	for _, b := range data {
		if quoted {
			if escaped {
				escaped = false
			} else if b == '\\' {
				escaped = true
			} else if b == '"' {
				quoted = false
			}
			continue
		}
		if b == '"' {
			quoted = true
		} else if b == '{' || b == '[' {
			depth++
			if depth > maxDepth {
				return nil, false
			}
		} else if b == '}' || b == ']' {
			depth--
		}
	}
	var value any
	if json.Unmarshal(data, &value) != nil {
		return nil, false
	}
	return value, true
}

// DecodeScalarJSON 对外暴露严格 JSON 解码能力，预先拒绝非法 UTF-8 与未配对 UTF-16 代理对转义。
// DecodeScalarJSON rejects invalid UTF-8 and unpaired surrogate escapes before decoding.
func DecodeScalarJSON(data []byte, maxDepth int) (any, bool) {
	return boundedJSON(data, maxDepth)
}

// scalarJSONEscapes 逐字节扫描 JSON 字符串中的 \uXXXX 转义序列，拦截孤立低代理项与未闭合的高代理项。
// encoding/json replaces unpaired UTF-16 escapes. Reject them before decoding
// so the transport never silently changes request or provider strings/keys.
func scalarJSONEscapes(data []byte) bool {
	quoted := false
	for i := 0; i < len(data); i++ {
		b := data[i]
		if !quoted {
			if b == '"' {
				quoted = true
			}
			continue
		}
		if b == '"' {
			quoted = false
			continue
		}
		if b != '\\' {
			continue
		}
		i++
		if i >= len(data) {
			return false
		}
		if data[i] != 'u' {
			continue
		}
		if i+4 >= len(data) {
			return false
		}
		unit, err := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
		if err != nil {
			return false
		}
		i += 4
		// 单独出现的低代理项（0xDC00~0xDFFF）非法，直接拒绝。
		if unit >= 0xdc00 && unit <= 0xdfff {
			return false
		}
		// 高代理项（0xD800~0xDBFF）后面必须紧跟合法的低代理项转义以构成完整码点。
		if unit >= 0xd800 && unit <= 0xdbff {
			if i+6 >= len(data) || data[i+1] != '\\' || data[i+2] != 'u' {
				return false
			}
			low, err := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
			if err != nil || low < 0xdc00 || low > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}
// transportObject 将动态 JSON 值断言为键值对象。
func transportObject(value any) (map[string]any, bool) { m, ok := value.(map[string]any); return m, ok }

// exactTransportKeys 校验映射表包含全部必填键，且不存在白名单之外的多余键。
func exactTransportKeys(m map[string]any, required []string, optional ...string) bool {
	for _, key := range required {
		if _, ok := m[key]; !ok {
			return false
		}
	}
	for key := range m {
		if !contains(required, key) && !contains(optional, key) {
			return false
		}
	}
	return true
}

// encodeHistoryMessages 校验对话消息序列并按目标适配器格式转换工具调用历史，同时返回是否包含工具交互历史。
// 强约束：assistant 发出的每组 toolCalls 必须紧随按原顺序一一对应的 tool 结果消息全部闭合，否则视为非法请求。
func encodeHistoryMessages(selection Selection, messages []any) ([]any, bool, error) {
	type pendingCall struct{ id, name string }
	encoded := make([]any, 0, len(messages))
	var pending []pendingCall
	cursor := 0
	hasHistory := false
	for _, raw := range messages {
		m, ok := transportObject(raw)
		if !ok {
			return nil, false, ErrInvalidRequest
		}
		role, roleOK := m["role"].(string)
		content, contentOK := m["content"].(string)
		if !roleOK || !contentOK {
			return nil, false, ErrInvalidRequest
		}
		if role == "tool" {
			// 工具回执消息必须严格匹配当前待回填游标对应的 toolCallId，并按适配器字段差异编码。
			if !exactTransportKeys(m, []string{"role", "content", "toolCallId"}) || cursor >= len(pending) || m["toolCallId"] != pending[cursor].id {
				return nil, false, ErrInvalidRequest
			}
			call := pending[cursor]
			if selection.Adapter == "ollama" {
				encoded = append(encoded, map[string]any{"role": "tool", "tool_name": call.name, "content": content})
			} else {
				encoded = append(encoded, map[string]any{"role": "tool", "tool_call_id": call.id, "content": content})
			}
			cursor++
			if cursor == len(pending) {
				pending = nil
				cursor = 0
			}
			continue
		}
		// 存在未闭合的 pending 工具调用时，不允许穿插其他角色消息。
		if len(pending) > 0 || !contains([]string{"system", "user", "assistant"}, role) {
			return nil, false, ErrInvalidRequest
		}
		callsValue, hasCalls := m["toolCalls"]
		if role != "assistant" || !hasCalls {
			if !exactTransportKeys(m, []string{"role", "content"}) {
				return nil, false, ErrInvalidRequest
			}
			encoded = append(encoded, m)
			continue
		}
		// assistant 携带 toolCalls：校验数量上限（<=32）、ID 唯一性及参数结构，再转换为目标协议格式。
		if !exactTransportKeys(m, []string{"role", "content", "toolCalls"}) {
			return nil, false, ErrInvalidRequest
		}
		calls, ok := callsValue.([]any)
		if !ok || len(calls) == 0 || len(calls) > 32 {
			return nil, false, ErrInvalidRequest
		}
		ids := map[string]bool{}
		providerCalls := make([]any, 0, len(calls))
		for index, rawCall := range calls {
			call, ok := transportObject(rawCall)
			if !ok || !exactTransportKeys(call, []string{"id", "name", "arguments"}) {
				return nil, false, ErrInvalidRequest
			}
			id, idOK := call["id"].(string)
			name, nameOK := call["name"].(string)
			args, argsOK := transportObject(call["arguments"])
			if !idOK || id == "" || utf8.RuneCountInString(id) > 128 || ids[id] || !nameOK || !toolName.MatchString(name) || !argsOK {
				return nil, false, ErrInvalidRequest
			}
			ids[id] = true
			pending = append(pending, pendingCall{id: id, name: name})
			if selection.Adapter == "ollama" {
				providerCalls = append(providerCalls, map[string]any{"type": "function", "function": map[string]any{"index": index, "name": name, "arguments": args}})
			} else {
				var buffer bytes.Buffer
				encoder := json.NewEncoder(&buffer)
				encoder.SetEscapeHTML(false)
				if encoder.Encode(args) != nil {
					return nil, false, ErrInvalidRequest
				}
				providerCalls = append(providerCalls, map[string]any{"id": id, "type": "function", "function": map[string]any{"name": name, "arguments": string(bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'}))}})
			}
		}
		hasHistory = true
		encoded = append(encoded, map[string]any{"role": "assistant", "content": content, "tool_calls": providerCalls})
	}
	// 整个消息序列结束时，不能残留尚未收到 tool 回执的工具调用。
	if len(pending) > 0 {
		return nil, false, ErrInvalidRequest
	}
	return encoded, hasHistory, nil
}

// encodeTransport 编码不含图片附件的纯文本/工具推理请求。
func encodeTransport(selection Selection, data []byte, stream bool) ([]byte, map[string]bool, bool, error) {
	return encodeTransportWithImages(selection, data, stream, nil)
}

// encodeTransportWithImages 校验业务请求载荷与模型能力匹配性，挂载可选视觉图片，并输出上游适配器专用 JSON 请求体。
// 返回值依次为：序列化后的请求体、已声明的工具名白名单、是否启用结构化输出、错误。
func encodeTransportWithImages(selection Selection, data []byte, stream bool, images []VisionImage) ([]byte, map[string]bool, bool, error) {
	if len(data) > transportLimit {
		return nil, nil, false, ErrInvalidRequest
	}
	raw, ok := boundedJSON(data, 64)
	if !ok {
		return nil, nil, false, ErrInvalidRequest
	}
	request, ok := transportObject(raw)
	if !ok || !exactTransportKeys(request, []string{"messages"}, "tools", "responseSchema") {
		return nil, nil, false, ErrInvalidRequest
	}
	messages, ok := request["messages"].([]any)
	if !ok || len(messages) < 1 || len(messages) > 128 {
		return nil, nil, false, ErrInvalidRequest
	}
	encodedMessages, hasHistory, err := encodeHistoryMessages(selection, messages)
	if err != nil {
		return nil, nil, false, err
	}
	imageBudget, err := attachVisionImages(selection, encodedMessages, images)
	if err != nil {
		return nil, nil, false, err
	}
	tools := []any{}
	if v, present := request["tools"]; present {
		tools, ok = v.([]any)
		if !ok || len(tools) > 32 {
			return nil, nil, false, ErrInvalidRequest
		}
	}
	names := map[string]bool{}
	encodedTools := []any{}
	for _, raw := range tools {
		tool, ok := transportObject(raw)
		if !ok || !exactTransportKeys(tool, []string{"name", "description", "parameters"}) {
			return nil, nil, false, ErrInvalidRequest
		}
		name, ok := tool["name"].(string)
		if !ok || !toolName.MatchString(name) || names[name] {
			return nil, nil, false, ErrInvalidRequest
		}
		if _, ok = tool["description"].(string); !ok {
			return nil, nil, false, ErrInvalidRequest
		}
		schema, ok := transportObject(tool["parameters"])
		if !ok || schema["type"] != "object" {
			return nil, nil, false, ErrInvalidRequest
		}
		names[name] = true
		encodedTools = append(encodedTools, map[string]any{"type": "function", "function": tool})
	}
	// 校验 responseSchema（须为 object 类型且不得与 tools 同时启用）及模型能力位。
	schema, structured := request["responseSchema"]
	if structured {
		m, ok := transportObject(schema)
		if !ok || m["type"] != "object" || len(tools) > 0 {
			return nil, nil, false, ErrInvalidRequest
		}
	}
	if ((len(tools) > 0 || hasHistory) && !contains(selection.Capabilities, "tools")) || (structured && !contains(selection.Capabilities, "structured-output")) {
		return nil, nil, false, ErrUnsupportedCapability
	}
	// 当请求声明了工具函数时强制关闭 stream，避免不同上游流式分片拼接工具参数的不一致行为。
	body := map[string]any{"model": selection.Model, "messages": encodedMessages, "stream": stream && len(names) == 0}
	switch selection.Adapter {
	case "openai-compatible":
		body["n"] = 1
		body["max_tokens"] = selection.MaxOutputTokens
	case "ollama":
		body["think"] = false
		body["options"] = map[string]any{"num_predict": selection.MaxOutputTokens, "num_ctx": selection.ContextWindowTokens}
	default:
		return nil, nil, false, ErrInvalidRequest
	}
	if len(tools) > 0 {
		body["tools"] = encodedTools
	}
	if structured {
		if selection.Adapter == "ollama" {
			body["format"] = schema
		} else {
			body["response_format"] = map[string]any{"type": "json_schema", "json_schema": map[string]any{"name": "output", "strict": true, "schema": schema}}
		}
	}
	// 关闭 HTML 转义以保留原始提示词字符，并复核最终序列化体积（基础 1MiB + 图片预算）和嵌套深度。
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	err = encoder.Encode(body)
	encoded := bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'})
	if err != nil || len(encoded) > transportLimit+imageBudget {
		return nil, nil, false, ErrInvalidRequest
	}
	if _, ok = boundedJSON(encoded, 70); !ok {
		return nil, nil, false, ErrInvalidRequest
	}
	return encoded, names, structured, nil
}
// transportTokens 从上游用量字典中提取非负安全整数 token 数；字段缺失时合法并返回 (nil, true)。
func transportTokens(m map[string]any, key string) (*int64, bool) {
	value, present := m[key]
	if !present {
		return nil, true
	}
	number, ok := value.(float64)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number < 0 || number > 9007199254740991 || number != math.Trunc(number) {
		return nil, false
	}
	result := int64(number)
	return &result, true
}

// normalizeTransport 严格解析并归一化不同上游适配器返回的完整响应 JSON，验证角色、工具白名单、结束原因及结构化对象约束。
func normalizeTransport(selection Selection, data []byte, names map[string]bool, structured bool) (InferenceResult, error) {
	invalid := func() (InferenceResult, error) { return InferenceResult{}, ErrInvalidProviderResponse }
	raw, ok := boundedJSON(data, 70)
	if !ok {
		return invalid()
	}
	response, ok := transportObject(raw)
	if !ok {
		return invalid()
	}
	openai := selection.Adapter == "openai-compatible"
	var message map[string]any
	finish := ""
	usage := map[string]any{}
	inputKey := "prompt_tokens"
	outputKey := "completion_tokens"
	// 按适配器协议解包助手消息、归一化 finishReason 及 token 用量键名。
	if openai {
		choices, ok := response["choices"].([]any)
		if !ok || len(choices) != 1 {
			return invalid()
		}
		choice, ok := transportObject(choices[0])
		if !ok || choice["index"] != float64(0) {
			return invalid()
		}
		reason, ok := choice["finish_reason"].(string)
		if !ok {
			return invalid()
		}
		finish = map[string]string{"stop": "stop", "length": "length", "tool_calls": "tool-calls", "content_filter": "content-filter"}[reason]
		if finish == "" {
			return invalid()
		}
		message, ok = transportObject(choice["message"])
		if !ok {
			return invalid()
		}
		if value := response["usage"]; value != nil {
			usage, ok = transportObject(value)
			if !ok {
				return invalid()
			}
		}
	} else {
		if response["done"] != true {
			return invalid()
		}
		finish, ok = response["done_reason"].(string)
		if !ok || (finish != "stop" && finish != "length") {
			return invalid()
		}
		message, ok = transportObject(response["message"])
		if !ok {
			return invalid()
		}
		usage = response
		inputKey = "prompt_eval_count"
		outputKey = "eval_count"
	}
	if message["role"] != "assistant" {
		return invalid()
	}
	input, ok := transportTokens(usage, inputKey)
	if !ok {
		return invalid()
	}
	output, ok := transportTokens(usage, outputKey)
	if !ok {
		return invalid()
	}
	calls := []any{}
	if value := message["tool_calls"]; value != nil {
		calls, ok = value.([]any)
		if !ok || len(calls) > 32 {
			return invalid()
		}
	}
	// 解析并校验模型提议的工具调用：函数名必须在请求白名单中、ID 不重复、参数必须是合法且深度受控的 JSON 对象。
	proposals := make([]ToolProposal, 0, len(calls))
	ids := map[string]bool{}
	for i, value := range calls {
		call, ok := transportObject(value)
		if !ok {
			return invalid()
		}
		typ, present := call["type"]
		if (openai || present) && typ != "function" {
			return invalid()
		}
		fn, ok := transportObject(call["function"])
		if !ok {
			return invalid()
		}
		name, ok := fn["name"].(string)
		if !ok || !names[name] {
			return invalid()
		}
		id := "ollama-" + strconvTransport(i)
		if openai {
			id, ok = call["id"].(string)
			if !ok || id == "" || utf8.RuneCountInString(id) > 128 || ids[id] {
				return invalid()
			}
		}
		ids[id] = true
		args := fn["arguments"]
		if openai {
			text, ok := args.(string)
			if !ok {
				return invalid()
			}
			args, ok = boundedJSON([]byte(text), 64)
			if !ok {
				return invalid()
			}
		} else {
			encoded, err := json.Marshal(args)
			if err != nil {
				return invalid()
			}
			if _, ok = boundedJSON(encoded, 64); !ok {
				return invalid()
			}
		}
		arguments, ok := transportObject(args)
		if !ok {
			return invalid()
		}
		proposals = append(proposals, ToolProposal{ID: id, Name: name, Arguments: arguments})
	}
	// 校验结束原因与正文/工具调用的组合一致性：无工具调用时禁止空文本；启用结构化输出时正文必须是合法 JSON 对象且正常结束。
	if len(calls) > 0 {
		if (openai && finish != "tool-calls") || (!openai && finish != "stop") {
			return invalid()
		}
		finish = "tool-calls"
	}
	text, textOK := message["content"].(string)
	content, present := message["content"]
	if !textOK && (!openai || !present || content != nil || len(calls) == 0) {
		return invalid()
	}
	if len(calls) == 0 && (text == "" || finish == "tool-calls") {
		return invalid()
	}
	if structured {
		v, ok := boundedJSON([]byte(text), 64)
		if !ok || finish != "stop" {
			return invalid()
		}
		if _, ok = transportObject(v); !ok {
			return invalid()
		}
	}
	return InferenceResult{Text: text, ToolCalls: proposals, FinishReason: finish, Usage: InferenceUsage{InputTokens: input, OutputTokens: output}}, nil
}
// strconvTransport 将工具调用序号格式化为十进制字符串，用于为 Ollama 生成确定性调用 ID。
func strconvTransport(i int) string { return strconv.Itoa(i) }

// transportIOError 按优先级区分调用方主动取消、单次请求超时与底层网络/上游不可用故障。
func transportIOError(parent, request context.Context) error {
	if parent.Err() != nil {
		return ErrCancelled
	}
	if request.Err() != nil {
		return ErrTimeout
	}
	return ErrProviderUnavailable
}

// Infer 使用服务端生成的路由快照执行纯文本/工具推理请求（不含多模态图片）。
// Infer receives only a server-created routing snapshot and JSON request. It
// never executes tools or claims JSON Schema validation of a provider reply.
func (t *Transport) Infer(ctx context.Context, snapshot Selection, request []byte) (InferenceResult, error) {
	return t.InferWithImages(ctx, snapshot, request, nil)
}

// InferWithImages 执行完整的一次性推理往返（可选附带多模态图片与通过上下文注入的流式 delta 回调）。
func (t *Transport) InferWithImages(ctx context.Context, snapshot Selection, request []byte, images []VisionImage) (InferenceResult, error) {
	if ctx.Err() != nil {
		return InferenceResult{}, ErrCancelled
	}
	selection := cloneSelection(snapshot)
	emit, _ := ctx.Value(deltaListenerKey{}).(DeltaListener)
	encoded, names, structured, err := encodeTransportWithImages(selection, request, emit != nil, images)
	if err != nil {
		return InferenceResult{}, err
	}
	if !ValidHTTPBaseURL(selection.BaseURL) {
		return InferenceResult{}, ErrInvalidRequest
	}
	// 若路由快照绑定了 APIKeyEnv，则通过服务端解析器读取并校验凭证仅含可见 ASCII 字符，防止 HTTP 头注入。
	credential := ""
	if selection.APIKeyEnv != nil {
		if t.resolver == nil {
			return InferenceResult{}, ErrMissingCredential
		}
		credential, err = t.resolver(*selection.APIKeyEnv)
		if err != nil || credential == "" {
			return InferenceResult{}, ErrMissingCredential
		}
		for _, b := range []byte(credential) {
			if b < 0x21 || b > 0x7e {
				return InferenceResult{}, ErrMissingCredential
			}
		}
	}
	path := "/chat/completions"
	if selection.Adapter == "ollama" {
		path = "/api/chat"
	}
	requestContext, cancel := context.WithTimeout(ctx, t.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(requestContext, http.MethodPost, strings.TrimRight(selection.BaseURL, "/")+path, bytes.NewReader(encoded))
	if err != nil {
		return InferenceResult{}, ErrInvalidRequest
	}
	// 禁用 bytes.Reader 自动附带的 GetBody，确保复用的连接写失败时标准库不会静默重放 POST 造成重复计费。
	// NewRequest adds GetBody for bytes.Reader, enabling a transparent retry
	// after a failed write on a reused connection. A single attempt is required.
	req.GetBody = nil
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept-Encoding", "identity")
	if credential != "" {
		req.Header.Set("Authorization", "Bearer "+credential)
	}
	response, err := t.client.Do(req)
	if err != nil {
		return InferenceResult{}, transportIOError(ctx, requestContext)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return InferenceResult{}, ErrProviderRejected
	}
	// 强制要求上游未返回非 identity 压缩编码，确保字节上限按真实载荷生效。
	encoding, encodingPresent := response.Header["Content-Encoding"]
	if encodingPresent && (len(encoding) != 1 || strings.ToLower(strings.Trim(encoding[0], " \t\n\v\f\r")) != "identity") {
		return InferenceResult{}, ErrInvalidProviderResponse
	}
	// 当上下文注册了流式监听器且请求不包含工具调用时走流式消费；否则按上限读取完整响应体并归一化。
	if emit != nil && len(names) == 0 {
		result, err := readProviderStream(response.Body, selection, structured, emit)
		if err != nil && requestContext.Err() != nil {
			return InferenceResult{}, transportIOError(ctx, requestContext)
		}
		return result, err
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, transportLimit+1))
	if err != nil {
		return InferenceResult{}, transportIOError(ctx, requestContext)
	}
	if len(body) > transportLimit {
		return InferenceResult{}, ErrResponseTooLarge
	}
	return normalizeTransport(selection, body, names, structured)
}
