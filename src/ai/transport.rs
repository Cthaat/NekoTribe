//! Internal provider transport. Tools are proposals only; decoded
//! structured objects still require business validation and authorization.
// 内部 AI 模型提供方统一传输层：适配 `openai-compatible` 与 `ollama` 两种上游协议，
// 负责请求编码（含多轮工具调用配对校验、受信任视觉图片注入与结构化输出约束）、
// SSE / NDJSON 流式分帧转发、非流式响应大小/压缩/JSON 深度防护、统一响应归一化及取消/超时协同。
use super::model_config::SelectionSnapshot;
use super::stream_response;
use crate::media::vision::{Image, MAX_IMAGES, MAX_TOTAL_IMAGE_BYTES};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::sync::watch;

/// 传输层机器可读错误码包装（隐藏底层 HTTP/解析细节，便于上游精准映射状态码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportError(pub &'static str);
impl TransportError {
    /// 返回静态错误码字符串。
    pub fn code(&self) -> &'static str {
        self.0
    }
}
impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for TransportError {}
const INVALID: TransportError = TransportError("INVALID_PROVIDER_RESPONSE");
const INVALID_REQUEST: TransportError = TransportError("INVALID_REQUEST");
/// 非图片请求体与单次响应累计读取的最大字节数（1 MiB）。
const LIMIT: usize = 1048576;
/// 流式响应单个 SSE/NDJSON 帧允许的最大字节数（64 KiB）。
const STREAM_FRAME_LIMIT: usize = 65536;
const TOO_LARGE: TransportError = TransportError("RESPONSE_TOO_LARGE");

/// 模型提议的一次工具调用；仅作为候选提案，执行前必须经过业务层白名单与权限验证。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolProposal {
    pub id: String,
    pub name: String,
    pub arguments: Map<String, Value>,
}

/// 归一化后的输入/输出 Token 消耗统计。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

/// 屏蔽协议差异后的统一模型推理结果。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceResult {
    pub text: String,
    pub tool_calls: Vec<ToolProposal>,
    pub finish_reason: String,
    pub usage: InferenceUsage,
}

/// 按凭据引用名惰性解析上游 API Key 的回调类型。
pub type CredentialResolver = Arc<dyn Fn(&str) -> Result<String, TransportError> + Send + Sync>;

/// 面向 AI 提供方的有界 HTTP 传输客户端（禁用重定向与自动重试）。
pub struct Transport {
    resolver: Option<CredentialResolver>,
    timeout: Duration,
    client: reqwest::Client,
}

/// 上游流式响应增量解析状态机（同时支持 OpenAI SSE 与 Ollama NDJSON 两种帧协议）。
struct ProviderStream {
    openai: bool,
    terminal: bool,
    frame: Vec<u8>,
    text: String,
    reason: Value,
    usage: Value,
    last: Value,
}

impl ProviderStream {
    /// 解析单个完整事件载荷：更新终止标记、用量与结束原因，并提取非空增量文本。
    fn record(&mut self, payload: &[u8]) -> Result<Option<String>, TransportError> {
        if self.openai && payload == b"[DONE]" {
            self.terminal = true;
            return Ok(None);
        }
        let response: Value = serde_json::from_slice(payload).map_err(|_| INVALID)?;
        let fragment = if self.openai {
            if !response["usage"].is_null() {
                self.usage = response["usage"].clone();
            }
            let choices = response["choices"].as_array().ok_or(INVALID)?;
            let Some(choice) = choices.first() else {
                return Ok(None);
            };
            if choice["index"].as_u64() != Some(0) {
                return Err(INVALID);
            }
            if !choice["finish_reason"].is_null() {
                self.reason = choice["finish_reason"].clone();
            }
            &choice["delta"]
        } else {
            self.terminal = response["done"] == true;
            if self.terminal {
                self.last = response.clone();
            }
            &response["message"]
        };
        // 流式通道不支持中途切入工具调用（含工具的请求在 encode 阶段已关闭 stream）
        if !fragment.is_object() || !fragment["tool_calls"].is_null() {
            return Err(INVALID);
        }
        let Some(text) = fragment["content"].as_str().filter(|text| !text.is_empty()) else {
            return Ok(None);
        };
        self.text.push_str(text);
        Ok(Some(text.to_owned()))
    }

    /// 消费单行原始流字节：Ollama 逐行即 JSON，OpenAI 按 SSE `data:` 累积直至空行分帧。
    fn line(&mut self, line: &[u8]) -> Result<Option<String>, TransportError> {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.len() > STREAM_FRAME_LIMIT {
            return Err(TOO_LARGE);
        }
        if !self.openai {
            return if line.is_empty() {
                Ok(None)
            } else {
                self.record(line)
            };
        }
        if line.is_empty() && !self.frame.is_empty() {
            let mut frame = std::mem::take(&mut self.frame);
            // 去除多行 `data:` 拼接时在末尾追加的换行符
            frame.pop();
            return self.record(&frame);
        }
        if let Some(data) = line.strip_prefix(b"data:") {
            if self.frame.len() + data.len() + 1 > STREAM_FRAME_LIMIT {
                return Err(TOO_LARGE);
            }
            self.frame
                .extend_from_slice(data.strip_prefix(b" ").unwrap_or(data));
            self.frame.push(b'\n');
        }
        Ok(None)
    }
}

/// 流式读取上游响应体并实时将增量文本推送至 `sender`，结束后复用 `normalize` 完成统一验收。
async fn read_provider_stream(
    response: &mut reqwest::Response,
    selection: &SelectionSnapshot,
    structured: bool,
    sender: tokio::sync::mpsc::Sender<axum::body::Bytes>,
) -> Result<InferenceResult, TransportError> {
    let mut state = ProviderStream {
        openai: selection.adapter == "openai-compatible",
        terminal: false,
        frame: Vec::new(),
        text: String::new(),
        reason: Value::Null,
        usage: Value::Null,
        last: Value::Null,
    };
    let mut bytes = 0;
    let mut line = Vec::new();
    let sender = &sender;
    // 若下游 SSE 消费者已断开导致通道关闭，立即将发送失败映射为 CANCELLED 中止拉流
    let emit = move |delta: String| async move {
        sender
            .send(stream_response::delta(&delta))
            .await
            .map_err(|_| TransportError("CANCELLED"))
    };
    while !state.terminal {
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| TransportError("PROVIDER_UNAVAILABLE"))?
        else {
            // 连接正常 EOF 时冲刷残留未换行片段及 SSE 尾帧
            if let Some(delta) = state.line(&line)? {
                emit(delta).await?;
            }
            if state.openai {
                if let Some(delta) = state.line(b"")? {
                    emit(delta).await?;
                }
            }
            break;
        };
        bytes += chunk.len();
        if bytes > LIMIT {
            return Err(TOO_LARGE);
        }
        for part in chunk.split_inclusive(|byte| *byte == b'\n') {
            let part_without_newline = part.strip_suffix(b"\n").unwrap_or(part);
            line.extend_from_slice(part_without_newline);
            if line.len() > STREAM_FRAME_LIMIT + 1 {
                return Err(TOO_LARGE);
            }
            if part.ends_with(b"\n") {
                if let Some(delta) = state.line(&line)? {
                    emit(delta).await?;
                }
                line.clear();
                if state.terminal {
                    break;
                }
            }
        }
    }
    // 必须收到上游显式终止标记（`[DONE]` 或 `done: true`），防止半截断流被误当作完整回答
    if !state.terminal {
        return Err(INVALID);
    }
    // 将流式累积结果重建为等价的非流式响应形态，统一交给 `normalize` 校验
    let message = json!({"role":"assistant","content":state.text});
    let formatted = if state.openai {
        json!({
            "choices":[{"index":0,"finish_reason":state.reason,"message":message}],
            "usage":state.usage
        })
    } else {
        state.last["message"] = message;
        state.last
    };
    normalize(selection, formatted, &HashSet::new(), structured)
}

/// 要求 JSON 值为对象，否则返回 `INVALID`。
fn object(v: &Value) -> Result<&Map<String, Value>, TransportError> {
    v.as_object().ok_or(INVALID)
}

/// 使用显式栈迭代检测已解析 JSON 值的嵌套深度不超过 `max`，防止递归栈溢出。
fn depth(v: &Value, max: usize) -> bool {
    let mut stack = vec![(v, 0)];
    while let Some((value, level)) = stack.pop() {
        match value {
            Value::Array(items) => {
                if level >= max {
                    return false;
                }
                stack.extend(items.iter().map(|v| (v, level + 1)));
            }
            Value::Object(items) => {
                if level >= max {
                    return false;
                }
                stack.extend(items.values().map(|v| (v, level + 1)));
            }
            _ => {}
        }
    }
    true
}

/// 在反序列化前扫描原始 JSON 字节校验 UTF-8 合法性与容器嵌套深度，拦截恶意超深载荷。
fn parse(data: &[u8], max: usize) -> Result<Value, TransportError> {
    // Reject invalid UTF-8/BOM and excess nesting before parsing.
    std::str::from_utf8(data).map_err(|_| INVALID)?;
    let mut level = 0usize;
    let mut quoted = false;
    let mut escaped = false;
    for byte in data {
        if quoted {
            if escaped {
                escaped = false
            } else if *byte == b'\\' {
                escaped = true
            } else if *byte == b'"' {
                quoted = false
            };
            continue;
        }
        match byte {
            b'"' => quoted = true,
            b'{' | b'[' => {
                level += 1;
                if level > max {
                    return Err(INVALID);
                }
            }
            b'}' | b']' => level = level.saturating_sub(1),
            _ => {}
        }
    }
    serde_json::from_slice(data).map_err(|_| INVALID)
}

/// 校验 JSON 对象包含全部必填键且不包含任何未声明键。
fn exact(m: &Map<String, Value>, required: &[&str], optional: &[&str]) -> bool {
    required.iter().all(|k| m.contains_key(*k))
        && m.keys()
            .all(|k| required.contains(&k.as_str()) || optional.contains(&k.as_str()))
}

/// 校验工具名称符合跨提供方安全标识符规范（ASCII 字母/下划线开头，总长 <= 64）。
fn tool_name(name: &str) -> bool {
    let mut b = name.bytes();
    let Some(first) = b.next() else { return false };
    name.len() <= 64
        && (first.is_ascii_alphabetic() || first == b'_')
        && b.all(|v| v.is_ascii_alphanumeric() || v == b'_')
}

/// 编码完成的请求体与供响应验收使用的工具名白名单、结构化输出标记。
struct Encoded {
    body: Vec<u8>,
    names: HashSet<String>,
    structured: bool,
}

/// 校验并按目标协议转换消息历史：强制每条 `assistant.toolCalls` 后紧跟顺序完全匹配的 `tool` 结果。
fn encode_history_messages(
    s: &SelectionSnapshot,
    messages: &[Value],
) -> Result<(Vec<Value>, bool), TransportError> {
    let mut output = Vec::with_capacity(messages.len());
    // 记录当前待配对的 (tool_call_id, tool_name) 列表及消费游标
    let mut pending: Vec<(String, String)> = Vec::new();
    let mut cursor = 0usize;
    let mut has_history = false;
    for value in messages {
        let message = value.as_object().ok_or(INVALID_REQUEST)?;
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .ok_or(INVALID_REQUEST)?;
        let content = message
            .get("content")
            .and_then(Value::as_str)
            .ok_or(INVALID_REQUEST)?;
        if role == "tool" {
            if !exact(message, &["role", "content", "toolCallId"], &[]) {
                return Err(INVALID_REQUEST);
            }
            // 工具结果必须严格按顺序匹配先前未闭合的 assistant 工具调用
            let (id, name) = pending.get(cursor).ok_or(INVALID_REQUEST)?;
            if message.get("toolCallId").and_then(Value::as_str) != Some(id.as_str()) {
                return Err(INVALID_REQUEST);
            }
            output.push(if s.adapter == "ollama" {
                json!({"role":"tool","tool_name":name,"content":content})
            } else {
                json!({"role":"tool","tool_call_id":id,"content":content})
            });
            cursor += 1;
            if cursor == pending.len() {
                pending.clear();
                cursor = 0;
            }
            continue;
        }
        // 尚有未配对工具调用时禁止插入其他角色消息
        if !pending.is_empty() || !matches!(role, "system" | "user" | "assistant") {
            return Err(INVALID_REQUEST);
        }
        if role != "assistant" || !message.contains_key("toolCalls") {
            if !exact(message, &["role", "content"], &[]) {
                return Err(INVALID_REQUEST);
            }
            output.push(value.clone());
            continue;
        }
        if !exact(message, &["role", "content", "toolCalls"], &[]) {
            return Err(INVALID_REQUEST);
        }
        let calls = message["toolCalls"].as_array().ok_or(INVALID_REQUEST)?;
        if calls.is_empty() || calls.len() > 32 {
            return Err(INVALID_REQUEST);
        }
        let mut ids = HashSet::new();
        let mut provider_calls = Vec::with_capacity(calls.len());
        for (index, raw) in calls.iter().enumerate() {
            let call = raw.as_object().ok_or(INVALID_REQUEST)?;
            if !exact(call, &["id", "name", "arguments"], &[]) {
                return Err(INVALID_REQUEST);
            }
            let id = call["id"].as_str().ok_or(INVALID_REQUEST)?;
            let name = call["name"].as_str().ok_or(INVALID_REQUEST)?;
            let args = call["arguments"].as_object().ok_or(INVALID_REQUEST)?;
            if id.is_empty()
                || id.chars().count() > 128
                || !ids.insert(id.to_owned())
                || !tool_name(name)
            {
                return Err(INVALID_REQUEST);
            }
            pending.push((id.to_owned(), name.to_owned()));
            // Ollama 接收对象形态的 arguments，OpenAI 兼容接口要求序列化为 JSON 字符串
            provider_calls.push(if s.adapter == "ollama" {
                json!({"type":"function","function":{"index":index,"name":name,"arguments":args}})
            } else {
                let arguments = serde_json::to_string(args).map_err(|_| INVALID_REQUEST)?;
                json!({"id":id,"type":"function","function":{"name":name,"arguments":arguments}})
            });
        }
        has_history = true;
        output.push(json!({"role":"assistant","content":content,"tool_calls":provider_calls}));
    }
    // 历史末尾不得残留未得到 tool 响应的悬空调用
    if !pending.is_empty() {
        return Err(INVALID_REQUEST);
    }
    Ok((output, has_history))
}

/// 校验并编码上游模型请求体：整合消息、图片、工具声明、结构化输出 schema 与能力门控。
fn encode(
    s: &SelectionSnapshot,
    input: &Value,
    stream: bool,
    images: &[Image],
) -> Result<Encoded, TransportError> {
    if !depth(input, 64) {
        return Err(INVALID_REQUEST);
    }
    let request = input.as_object().ok_or(INVALID_REQUEST)?;
    if !exact(request, &["messages"], &["tools", "responseSchema"]) {
        return Err(INVALID_REQUEST);
    }
    let messages = request["messages"].as_array().ok_or(INVALID_REQUEST)?;
    if messages.is_empty() || messages.len() > 128 {
        return Err(INVALID_REQUEST);
    }
    let (mut encoded_messages, has_history) = encode_history_messages(s, messages)?;
    if !images.is_empty() {
        add_images(s, &mut encoded_messages, images)?;
    }
    let empty = Vec::new();
    let tools = match request.get("tools") {
        None => &empty,
        Some(v) => v.as_array().ok_or(INVALID_REQUEST)?,
    };
    if tools.len() > 32 {
        return Err(INVALID_REQUEST);
    }
    let mut names = HashSet::new();
    let mut encoded_tools = Vec::new();
    for value in tools {
        let tool = value.as_object().ok_or(INVALID_REQUEST)?;
        if !exact(tool, &["name", "description", "parameters"], &[]) {
            return Err(INVALID_REQUEST);
        }
        let name = tool["name"].as_str().ok_or(INVALID_REQUEST)?;
        if !tool_name(name)
            || !names.insert(name.to_owned())
            || !tool["description"].is_string()
            || !tool["parameters"].is_object()
            || tool["parameters"]["type"] != "object"
        {
            return Err(INVALID_REQUEST);
        }
        encoded_tools.push(json!({"type":"function","function":tool}));
    }
    // `responseSchema` 必须为 JSON object schema 且不可与工具调用同时启用
    let schema = request.get("responseSchema");
    if let Some(v) = schema {
        if !v.is_object() || v["type"] != "object" || !tools.is_empty() {
            return Err(INVALID_REQUEST);
        }
    }
    // 校验所选模型快照声明了本次请求所需的 `tools` / `structured-output` 能力
    if ((!tools.is_empty() || has_history) && !s.capabilities.iter().any(|v| v == "tools"))
        || (schema.is_some() && !s.capabilities.iter().any(|v| v == "structured-output"))
    {
        return Err(TransportError("UNSUPPORTED_CAPABILITY"));
    }
    // 当存在可用工具时强制关闭流式输出，确保工具调用解析走完整的非流式校验路径
    let mut body =
        json!({"model":s.model,"messages":encoded_messages,"stream":stream && names.is_empty()});
    match s.adapter.as_str() {
        "openai-compatible" => {
            body["n"] = json!(1);
            body["max_tokens"] = json!(s.max_output_tokens)
        }
        "ollama" => {
            // 关闭模型隐藏思考链输出，并显式下发输出上限与上下文窗口
            body["think"] = json!(false);
            body["options"] =
                json!({"num_predict":s.max_output_tokens,"num_ctx":s.context_window_tokens})
        }
        _ => return Err(INVALID_REQUEST),
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(encoded_tools)
    }
    if let Some(schema) = schema {
        if s.adapter == "ollama" {
            body["format"] = schema.clone()
        } else {
            body["response_format"] = json!({"type":"json_schema","json_schema":{"name":"output","strict":true,"schema":schema}})
        }
    }
    if !depth(&body, 70) {
        return Err(INVALID_REQUEST);
    }
    let body = serde_json::to_vec(&body).map_err(|_| INVALID_REQUEST)?;
    // 基础文本载荷上限为 1 MiB，已校验视觉图片的 Base64 体积单独计入额外放行配额
    let image_allowance = images
        .iter()
        .map(|image| image.bytes().len().div_ceil(3) * 4 + 128)
        .sum::<usize>();
    if body.len() > LIMIT + image_allowance {
        return Err(INVALID_REQUEST);
    }
    Ok(Encoded {
        body,
        names,
        structured: schema.is_some(),
    })
}

/// 校验视觉能力与图片总限额后，将受信任图片仅附加到最后一条 `user` 消息中。
fn add_images(
    selection: &SelectionSnapshot,
    messages: &mut [Value],
    images: &[Image],
) -> Result<(), TransportError> {
    if !selection
        .capabilities
        .iter()
        .any(|capability| capability == "vision")
    {
        return Err(TransportError("UNSUPPORTED_CAPABILITY"));
    }
    if images.len() > MAX_IMAGES
        || images
            .iter()
            .map(|image| image.bytes().len())
            .sum::<usize>()
            > MAX_TOTAL_IMAGE_BYTES
    {
        return Err(INVALID_REQUEST);
    }
    let last = messages
        .last_mut()
        .filter(|message| message["role"] == "user")
        .ok_or(INVALID_REQUEST)?;
    if selection.adapter == "ollama" {
        last["images"] = json!(
            images
                .iter()
                .map(|image| STANDARD.encode(image.bytes()))
                .collect::<Vec<_>>()
        );
    } else {
        let mut content = vec![json!({"type":"text","text":last["content"]})];
        content.extend(images.iter().map(|image| {
            let url = format!(
                "data:{};base64,{}",
                image.mime(),
                STANDARD.encode(image.bytes())
            );
            json!({"type":"image_url","image_url":{"url":url}})
        }));
        last["content"] = Value::Array(content);
    }
    Ok(())
}

/// 解析可选的 Token 用量字段，要求其为 JS 安全整数范围内的非负有限整数。
fn tokens(m: &Map<String, Value>, key: &str) -> Result<Option<u64>, TransportError> {
    let Some(v) = m.get(key) else { return Ok(None) };
    let number = v.as_f64().ok_or(INVALID)?;
    if !number.is_finite() || !(0.0..=9007199254740991.0).contains(&number) || number.fract() != 0.0
    {
        return Err(INVALID);
    }
    Ok(Some(number as u64))
}

#[cfg(test)]
mod vision_tests {
    use super::*;
    use crate::media::vision::Image;

    #[test]
    fn adapters_place_trusted_images_in_the_final_user_message_only() {
        let image = Image::validated("image/png", b"\x89PNG\r\n\x1a\nfixture".to_vec()).unwrap();
        let input = json!({"messages":[{"role":"system","content":"rules"},{"role":"user","content":"review"}]});
        for adapter in ["openai-compatible", "ollama"] {
            let mut model = SelectionSnapshot {
                configuration_revision: 1,
                role: "writing".into(),
                profile_id: "profile".into(),
                provider_id: "provider".into(),
                adapter: adapter.into(),
                base_url: "http://localhost".into(),
                model: "fixture".into(),
                model_version: None,
                api_key_env: None,
                capabilities: vec!["vision".into()],
                context_window_tokens: 8192,
                max_output_tokens: 512,
            };
            let encoded = encode(&model, &input, false, std::slice::from_ref(&image)).unwrap();
            let body: Value = serde_json::from_slice(&encoded.body).unwrap();
            assert_eq!(body["messages"][0], input["messages"][0]);
            let user = &body["messages"][1];
            if adapter == "ollama" {
                assert_eq!(user["content"], "review");
                assert_eq!(user["images"], json!(["iVBORw0KGgpmaXh0dXJl"]));
            } else {
                assert_eq!(user["content"][0], json!({"type":"text","text":"review"}));
                assert_eq!(
                    user["content"][1]["image_url"]["url"],
                    "data:image/png;base64,iVBORw0KGgpmaXh0dXJl"
                );
                assert!(user.get("images").is_none());
            }
            model.capabilities.clear();
            assert!(encode(&model, &input, false, std::slice::from_ref(&image)).is_err());
        }
    }
}
/// 将 OpenAI 或 Ollama 原始 JSON 响应校验并归一化为 `InferenceResult`。
fn normalize(
    s: &SelectionSnapshot,
    raw: Value,
    names: &HashSet<String>,
    structured: bool,
) -> Result<InferenceResult, TransportError> {
    let response = object(&raw)?;
    let openai = s.adapter == "openai-compatible";
    // 1. 按协议提取主消息、规范化结束原因与 Token 用量
    let (message, mut finish, input_tokens, output_tokens) = if openai {
        let choices = response
            .get("choices")
            .and_then(Value::as_array)
            .ok_or(INVALID)?;
        if choices.len() != 1 {
            return Err(INVALID);
        }
        let choice = object(&choices[0])?;
        if choice.get("index").and_then(Value::as_f64) != Some(0.0) {
            return Err(INVALID);
        }
        let finish = match choice.get("finish_reason").and_then(Value::as_str) {
            Some("stop") => "stop",
            Some("length") => "length",
            Some("tool_calls") => "tool-calls",
            Some("content_filter") => "content-filter",
            _ => return Err(INVALID),
        };
        let empty = Map::new();
        let usage = match response.get("usage") {
            None | Some(Value::Null) => &empty,
            Some(v) => object(v)?,
        };
        (
            object(choice.get("message").ok_or(INVALID)?)?,
            finish,
            tokens(usage, "prompt_tokens")?,
            tokens(usage, "completion_tokens")?,
        )
    } else {
        if response.get("done") != Some(&Value::Bool(true)) {
            return Err(INVALID);
        }
        let finish = match response.get("done_reason").and_then(Value::as_str) {
            Some("stop") => "stop",
            Some("length") => "length",
            _ => return Err(INVALID),
        };
        (
            object(response.get("message").ok_or(INVALID)?)?,
            finish,
            tokens(response, "prompt_eval_count")?,
            tokens(response, "eval_count")?,
        )
    };
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return Err(INVALID);
    }
    let empty = Vec::new();
    let calls = match message.get("tool_calls") {
        None | Some(Value::Null) => &empty,
        Some(v) => v.as_array().ok_or(INVALID)?,
    };
    if calls.len() > 32 {
        return Err(INVALID);
    }
    // 2. 校验每条工具调用提案：名称必须在本次下发的白名单内，ID 去重，参数须为合规深度 JSON 对象
    let mut proposals = Vec::new();
    let mut ids = HashSet::new();
    for (index, value) in calls.iter().enumerate() {
        let call = object(value)?;
        if (openai || call.contains_key("type"))
            && call.get("type").and_then(Value::as_str) != Some("function")
        {
            return Err(INVALID);
        }
        let function = object(call.get("function").ok_or(INVALID)?)?;
        let name = function
            .get("name")
            .and_then(Value::as_str)
            .ok_or(INVALID)?;
        if !names.contains(name) {
            return Err(INVALID);
        }
        let id = if openai {
            let id = call.get("id").and_then(Value::as_str).ok_or(INVALID)?;
            if id.is_empty() || id.chars().count() > 128 || !ids.insert(id.to_owned()) {
                return Err(INVALID);
            }
            id.to_owned()
        } else {
            // Ollama 不返回调用 ID，按顺序合成确定性本地 ID
            format!("ollama-{index}")
        };
        let args = function.get("arguments").ok_or(INVALID)?;
        let args = if openai {
            parse(args.as_str().ok_or(INVALID)?.as_bytes(), 64)?
        } else {
            if !depth(args, 64) {
                return Err(INVALID);
            }
            args.clone()
        };
        proposals.push(ToolProposal {
            id,
            name: name.to_owned(),
            arguments: object(&args)?.clone(),
        });
    }
    // 3. 核对工具提案与结束原因的一致性，并将 Ollama 的 stop + tool_calls 统一归约成 "tool-calls"
    if !calls.is_empty() {
        if (openai && finish != "tool-calls") || (!openai && finish != "stop") {
            return Err(INVALID);
        }
        finish = "tool-calls"
    }
    let text = match message.get("content") {
        Some(Value::String(v)) => v.clone(),
        Some(Value::Null) if openai && !calls.is_empty() => String::new(),
        _ => return Err(INVALID),
    };
    if calls.is_empty() && (text.is_empty() || finish == "tool-calls") {
        return Err(INVALID);
    }
    // 4. 结构化输出模式下要求正常结束且文本必须能安全解析为 JSON 对象
    if structured {
        if finish != "stop" {
            return Err(INVALID);
        }
        object(&parse(text.as_bytes(), 64)?)?;
    }
    Ok(InferenceResult {
        text,
        tool_calls: proposals,
        finish_reason: finish.to_owned(),
        usage: InferenceUsage {
            input_tokens,
            output_tokens,
        },
    })
}

/// 将可选取消 watch 通道转换为挂起至收到 `true` 时完成的 Future。
async fn cancelled(mut signal: Option<watch::Receiver<bool>>) {
    if let Some(ref mut receiver) = signal {
        loop {
            if *receiver.borrow() {
                return;
            }
            if receiver.changed().await.is_err() {
                break;
            }
        }
    }
    std::future::pending::<()>().await;
}
impl Transport {
    /// 构造常规模型传输客户端（遵循系统代理配置，默认超时 30 秒）。
    pub fn new(
        resolver: Option<CredentialResolver>,
        timeout_ms: Option<u64>,
    ) -> Result<Self, TransportError> {
        Self::build(resolver, timeout_ms, false)
    }

    /// 构造直连（`no_proxy`）模型传输客户端，供受审批绑定管控的场景使用。
    pub(super) fn new_direct(resolver: Option<CredentialResolver>) -> Result<Self, TransportError> {
        Self::build(resolver, None, true)
    }

    /// 校验超时区间（1ms..=300s）并构建禁用重定向与重试的底层 `reqwest::Client`。
    fn build(
        resolver: Option<CredentialResolver>,
        timeout_ms: Option<u64>,
        direct: bool,
    ) -> Result<Self, TransportError> {
        let timeout = timeout_ms.unwrap_or(30000);
        if !(1..=300000).contains(&timeout) {
            return Err(INVALID_REQUEST);
        }
        let builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never());
        let client = if direct { builder.no_proxy() } else { builder }
            .build()
            .map_err(|_| TransportError("PROVIDER_UNAVAILABLE"))?;
        Ok(Self {
            resolver,
            timeout: Duration::from_millis(timeout),
            client,
        })
    }
    /// 执行纯文本模型推理，支持通过 `cancel` 信号或丢弃 Future 立即取消请求。
    /// A true watch value cancels this call. Dropping the future also cancels I/O.
    pub async fn infer(
        &self,
        snapshot: &SelectionSnapshot,
        input: &Value,
        cancel: Option<watch::Receiver<bool>>,
    ) -> Result<InferenceResult, TransportError> {
        self.infer_with_images(snapshot, input, &[], cancel).await
    }

    /// 执行可附带受信任视觉图片的模型推理，并在流式通道可用且无工具调用时实时透传增量文本。
    pub(crate) async fn infer_with_images(
        &self,
        snapshot: &SelectionSnapshot,
        input: &Value,
        images: &[Image],
        cancel: Option<watch::Receiver<bool>>,
    ) -> Result<InferenceResult, TransportError> {
        // 发起网络调用前先检查是否已被取消
        if cancel.as_ref().is_some_and(|signal| *signal.borrow()) {
            return Err(TransportError("CANCELLED"));
        }
        let selection = snapshot.clone();
        let stream = stream_response::sender();
        let encoded = encode(&selection, input, stream.is_some(), images)?;
        let path = if selection.adapter == "ollama" {
            "/api/chat"
        } else {
            "/chat/completions"
        };
        let url = reqwest::Url::parse(&format!(
            "{}{path}",
            selection.base_url.trim_end_matches('/')
        ))
        .map_err(|_| INVALID_REQUEST)?;
        // 严格限制目标 URL 不得夹带用户凭据、查询参数或锚点片段
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(INVALID_REQUEST);
        }
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static("application/json"),
        );
        // 强制声明 identity 编码，防止上游返回压缩炸弹绕过体积上限校验
        headers.insert(
            reqwest::header::ACCEPT_ENCODING,
            reqwest::header::HeaderValue::from_static("identity"),
        );
        if let Some(reference) = &selection.api_key_env {
            let resolver = self
                .resolver
                .as_ref()
                .ok_or(TransportError("MISSING_CREDENTIAL"))?;
            let key = resolver(reference).map_err(|_| TransportError("MISSING_CREDENTIAL"))?;
            if key.is_empty() || !key.bytes().all(|v| (0x21..=0x7e).contains(&v)) {
                return Err(TransportError("MISSING_CREDENTIAL"));
            }
            let mut authorization =
                reqwest::header::HeaderValue::from_str(&format!("Bearer {key}"))
                    .map_err(|_| TransportError("MISSING_CREDENTIAL"))?;
            // 标记敏感请求头避免被调试日志意外打印
            authorization.set_sensitive(true);
            headers.insert(reqwest::header::AUTHORIZATION, authorization);
        }
        let operation = async {
            let mut response = self
                .client
                .post(url)
                .headers(headers)
                .body(encoded.body)
                .send()
                .await
                .map_err(|_| TransportError("PROVIDER_UNAVAILABLE"))?;
            if !response.status().is_success() {
                return Err(TransportError("PROVIDER_REJECTED"));
            }
            // 拒绝任何非 identity 的 Content-Encoding 响应头
            let encodings = response
                .headers()
                .get_all(reqwest::header::CONTENT_ENCODING);
            let values: Vec<_> = encodings.iter().collect();
            if !values.is_empty()
                && (values.len() != 1
                    || values[0]
                        .to_str()
                        .map(|v| {
                            !v.trim_matches(|c: char| {
                                matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
                            })
                            .eq_ignore_ascii_case("identity")
                        })
                        .unwrap_or(true))
            {
                return Err(INVALID);
            }
            // 流式路径：仅当任务上下文注入了 SSE 发送器且本次未提供工具列表时启用
            if let Some(sender) = stream.filter(|_| encoded.names.is_empty()) {
                return read_provider_stream(&mut response, &selection, encoded.structured, sender)
                    .await;
            }
            // 非流式路径：分块有界读取至多 1 MiB 响应并完成安全解析与归一化
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| TransportError("PROVIDER_UNAVAILABLE"))?
            {
                if bytes.len() + chunk.len() > LIMIT {
                    return Err(TransportError("RESPONSE_TOO_LARGE"));
                }
                bytes.extend_from_slice(&chunk)
            }
            normalize(
                &selection,
                parse(&bytes, 70)?,
                &encoded.names,
                encoded.structured,
            )
        };
        // 优先响应取消信号，同时为整个网络与响应读取阶段设置统一超时
        tokio::select! {biased;_ = cancelled(cancel)=>Err(TransportError("CANCELLED")),result=tokio::time::timeout(self.timeout,operation)=>result.map_err(|_|TransportError("TIMEOUT"))?}
    }
}
