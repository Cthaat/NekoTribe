// AI 模型推理 HTTP 传输层（统一适配 `openai-compatible` 与 `ollama` 协议）。
// 负责严格的请求 JSON 净化、消息/工具调用/视觉图像编码、流式与非流式响应字节上限控制、
// 协议差异归一化，以及凭证解析、重定向禁用、超时和调用方 AbortSignal 联动取消。

import type { AiModelSelection } from './model-configuration.ts';
import vision from '../../../specifications/requirements/ai-vision.json' with { type: 'json' };

/** 推理传输层对外暴露的标准化错误码。 */
export type AiTransportErrorCode = 'INVALID_REQUEST' | 'UNSUPPORTED_CAPABILITY' | 'MISSING_CREDENTIAL' |
  'PROVIDER_UNAVAILABLE' | 'PROVIDER_REJECTED' | 'INVALID_PROVIDER_RESPONSE' | 'RESPONSE_TOO_LARGE' | 'TIMEOUT' | 'CANCELLED';

/** 推理传输层受控错误类型，携带机器可读的 `code`。 */
export class AiTransportError extends Error {
  readonly code: AiTransportErrorCode;
  constructor(code: AiTransportErrorCode) { super(code); this.name = 'AiTransportError'; this.code = code; }
}
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ObjectValue = { [key: string]: Json };

/** 跨提供商归一化后的推理输出结构。 */
export interface AiInferenceResult {
  text: string;
  toolCalls: { id: string; name: string; arguments: ObjectValue }[];
  finishReason: 'stop' | 'length' | 'tool-calls' | 'content-filter';
  usage: { inputTokens: number | null; outputTokens: number | null };
}

/** 流式增量文本回调，每收到提供商文本片段时触发。 */
export type AiDeltaListener = (text: string) => void | Promise<void>;
// 单次请求/响应允许的最大非图像字节数（1MB）与单条流帧上限（64KB）。
const LIMIT = 1048576;
const STREAM_FRAME_LIMIT = 65536;

/** 校验字符串不包含孤立 UTF-16 代理码元，确保序列化为合法 Unicode 标量值序列。 */
function scalarString(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = value.charCodeAt(++index);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/** 抛出指定错误码的 `AiTransportError`。 */
function fail(code: AiTransportErrorCode = 'INVALID_PROVIDER_RESPONSE'): never { throw new AiTransportError(code); }

/** 断言 JSON 值为非数组普通对象。 */
function object(value: Json | undefined, code: AiTransportErrorCode = 'INVALID_PROVIDER_RESPONSE'): ObjectValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(code);
  return value;
}

// Check before cloning: bounded traversal rejects getters, custom serialization,
// exotic objects, holes, cycles and non-JSON values.
// 使用显式栈进行有界 DFS 遍历校验，随后经 JSON 往返生成脱离原引用与原型的纯净副本。
function jsonCopy(value: unknown, depth: number, code: AiTransportErrorCode): Json {
  const seen = new Set<object>();
  const stack: { value: unknown; depth: number; leave?: boolean }[] = [{ value, depth: 0 }];
  while (stack.length) {
    const item = stack.pop();
    if (!item) break;
    const current = item.value;
    if (typeof current === 'string') { if (!scalarString(current)) fail(code); continue; }
    if (current === null || typeof current === 'boolean') continue;
    if (typeof current === 'number' && Number.isFinite(current)) continue;
    if (typeof current !== 'object') fail(code);
    if (item.leave) { seen.delete(current); continue; }
    if (item.depth >= depth || seen.has(current)) fail(code);
    const array = Array.isArray(current);
    // 仅允许标准数组或普通/null 原型对象，拒绝自定义类实例与代理对象。
    if (array ? Object.getPrototypeOf(current) !== Array.prototype : Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null) fail(code);
    const names = Reflect.ownKeys(current);
    if (names.some(name => typeof name !== 'string' || !scalarString(name))) fail(code);
    // 数组必须稠密且不含自定义附加属性，避免隐藏键污染 JSON 负载。
    if (array && (names.length !== current.length + 1 || names.some(name => name !== 'length' &&
      (!/^(0|[1-9]\d*)$/.test(String(name)) || Number(name) >= current.length || Number(name) >= 4294967295)))) fail(code);
    seen.add(current); stack.push({ value: current, depth: item.depth, leave: true });
    for (const name of names) {
      if (array && name === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) fail(code);
      stack.push({ value: descriptor.value, depth: item.depth + 1 });
    }
  }
  return JSON.parse(JSON.stringify(value)) as Json;
}

/** 断言对象包含所有必填键且不包含任何白名单之外的未知键。 */
function exact(value: ObjectValue, required: string[], optional: string[] = []): void {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) fail('INVALID_REQUEST');
}

/** 安全解析提供商返回的 JSON 字符串并校验深度限制。 */
function parsed(text: string, depth = 70): Json {
  try { return jsonCopy(JSON.parse(text), depth, 'INVALID_PROVIDER_RESPONSE'); } catch { return fail(); }
}

/**
 * 校验对话消息序列并转换为目标适配器协议格式。
 * 强制不变量：助手发出 `toolCalls` 后，紧随其后的消息必须按精确顺序逐一返回匹配的 `tool` 响应。
 */
function encodeMessages(selection: AiModelSelection, messages: Json[]): { encoded: Json[]; hasHistory: boolean } {
  const encoded: Json[] = [];
  // 记录当前待回填的工具调用队列及匹配游标。
  let pending: { id: string; name: string }[] = [];
  let cursor = 0;
  let hasHistory = false;
  for (const raw of messages) {
    const message = object(raw, 'INVALID_REQUEST');
    if (typeof message.role !== 'string' || typeof message.content !== 'string') fail('INVALID_REQUEST');
    if (message.role === 'tool') {
      exact(message, ['role', 'content', 'toolCallId']);
      const call = pending[cursor];
      if (!call || message.toolCallId !== call.id) fail('INVALID_REQUEST');
      encoded.push(selection.adapter === 'ollama'
        ? { role: 'tool', tool_name: call.name, content: message.content }
        : { role: 'tool', tool_call_id: call.id, content: message.content });
      cursor++;
      if (cursor === pending.length) { pending = []; cursor = 0; }
      continue;
    }
    if (pending.length || !['system', 'user', 'assistant'].includes(message.role)) fail('INVALID_REQUEST');
    if (message.role !== 'assistant' || !Object.hasOwn(message, 'toolCalls')) {
      exact(message, ['role', 'content']);
      encoded.push(message);
      continue;
    }
    exact(message, ['role', 'content', 'toolCalls']);
    if (!Array.isArray(message.toolCalls) || message.toolCalls.length < 1 || message.toolCalls.length > 32) fail('INVALID_REQUEST');
    const ids = new Set<string>();
    const providerCalls = message.toolCalls.map((rawCall, index): Json => {
      const call = object(rawCall, 'INVALID_REQUEST');
      exact(call, ['id', 'name', 'arguments']);
      if (typeof call.id !== 'string' || !call.id || [...call.id].length > 128 || ids.has(call.id) ||
          typeof call.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(call.name)) fail('INVALID_REQUEST');
      const args = object(call.arguments, 'INVALID_REQUEST');
      ids.add(call.id); pending.push({ id: call.id, name: call.name });
      // Ollama 期望对象形式 arguments，OpenAI-compatible 期望 JSON 字符串形式 arguments。
      if (selection.adapter === 'ollama') {
        return { type: 'function', function: { index, name: call.name, arguments: args } };
      }
      return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(args) } };
    });
    hasHistory = true;
    encoded.push({ role: 'assistant', content: message.content, tool_calls: providerCalls });
  }
  // 序列结束时不得存在尚未回填结果的工具调用。
  if (pending.length) fail('INVALID_REQUEST');
  return { encoded, hasHistory };
}

/**
 * 校验并编码附加在末尾用户消息上的 Base64 图像数组，返回图像编码占用的额外字节配额。
 * 依据 `ai-vision.json` 限制图片张数、MIME 白名单、单张大小与总字节数。
 */
function encodeImages(selection: AiModelSelection, messages: Json[], input: Json | undefined): number {
  if (input === undefined) return 0;
  if (!selection.capabilities.includes('vision')) fail('UNSUPPORTED_CAPABILITY');
  const message = object(messages.at(-1), 'INVALID_REQUEST');
  if (message.role !== 'user' || typeof message.content !== 'string' ||
      !Array.isArray(input) || input.length < 1 || input.length > vision.max_images) fail('INVALID_REQUEST');
  let bytes = 0;
  let encodedBytes = 0;
  const images = input.map(value => {
    const image = object(value, 'INVALID_REQUEST');
    exact(image, ['mime_type', 'data']);
    if (typeof image.mime_type !== 'string' || !vision.mime_types.includes(image.mime_type) ||
        typeof image.data !== 'string' || image.data.length > Math.ceil(vision.max_image_bytes / 3) * 4 ||
        image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) fail('INVALID_REQUEST');
    // 由 Base64 长度与尾部 `=` 填充位反推精确解码字节数，避免超出单张与总量上限。
    const padding = image.data.endsWith('==') ? 2 : image.data.endsWith('=') ? 1 : 0;
    const size = image.data.length / 4 * 3 - padding;
    if (size < 1 || size > vision.max_image_bytes) fail('INVALID_REQUEST');
    bytes += size;
    encodedBytes += image.data.length + 128;
    return {mime: image.mime_type, data: image.data};
  });
  if (bytes > vision.max_total_image_bytes) fail('INVALID_REQUEST');
  if (selection.adapter === 'ollama') {
    message.images = images.map(image => image.data);
  } else if (selection.adapter === 'openai-compatible') {
    message.content = [
      {type:'text', text:message.content},
      ...images.map(image => ({type:'image_url',image_url:{url:`data:${image.mime};base64,${image.data}`}})),
    ];
  } else fail('INVALID_REQUEST');
  return encodedBytes;
}

/**
 * 校验统一推理入参并构建适配特定提供商（OpenAI-compatible / Ollama）的请求体。
 * 强制校验工具定义与 `responseSchema` 互斥，以及所选模型的能力集合匹配请求需求。
 */
function requestBody(selection: AiModelSelection, input: unknown): { body: ObjectValue; tools: Set<string>; structured: boolean; imageBytes: number } {
  const request = object(jsonCopy(input, 64, 'INVALID_REQUEST'), 'INVALID_REQUEST');
  exact(request, ['messages'], ['tools', 'responseSchema', 'images']);
  if (!Array.isArray(request.messages) || request.messages.length < 1 || request.messages.length > 128) fail('INVALID_REQUEST');
  const { encoded: messages, hasHistory } = encodeMessages(selection, request.messages);
  const imageBytes = encodeImages(selection, messages, request.images);
  const tools = Object.hasOwn(request, 'tools') ? request.tools : [];
  if (!Array.isArray(tools) || tools.length > 32) fail('INVALID_REQUEST');
  const names = new Set<string>();
  for (const raw of tools) {
    const tool = object(raw, 'INVALID_REQUEST'); exact(tool, ['name', 'description', 'parameters']);
    if (typeof tool.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tool.name) || names.has(tool.name) || typeof tool.description !== 'string') fail('INVALID_REQUEST');
    if (object(tool.parameters, 'INVALID_REQUEST').type !== 'object') fail('INVALID_REQUEST');
    names.add(tool.name);
  }
  const structured = Object.hasOwn(request, 'responseSchema');
  // 结构化 JSON Schema 输出不允许与工具调用同时启用。
  if (structured && (object(request.responseSchema, 'INVALID_REQUEST').type !== 'object' || tools.length)) fail('INVALID_REQUEST');
  if (((tools.length || hasHistory) && !selection.capabilities.includes('tools')) || (structured && !selection.capabilities.includes('structured-output'))) fail('UNSUPPORTED_CAPABILITY');
  const body: ObjectValue = { model: selection.model, messages, stream: false };
  if (selection.adapter === 'openai-compatible') { body.n = 1; body.max_tokens = selection.maxOutputTokens; }
  else if (selection.adapter === 'ollama') {
    // Keep the bounded output budget available for the result returned to the user.
    body.think = false;
    body.options = { num_predict: selection.maxOutputTokens, num_ctx: selection.contextWindowTokens };
  }
  else fail('INVALID_REQUEST');
  if (tools.length) body.tools = tools.map(tool => ({ type: 'function', function: tool }));
  if (structured) {
    const schema = request.responseSchema;
    if (schema === undefined) fail('INVALID_REQUEST');
    if (selection.adapter === 'ollama') body.format = schema;
    else body.response_format = { type: 'json_schema', json_schema: { name: 'output', strict: true, schema } };
  }
  jsonCopy(body, 70, 'INVALID_REQUEST');
  return { body, tools: names, structured, imageBytes };
}

/** 校验并提取可选的非负整数 token 计数。 */
function tokens(value: Json | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail();
  return value;
}

/**
 * 将 OpenAI-compatible 或 Ollama 响应体归一化为 `AiInferenceResult`。
 * 严格核对结束原因、工具名称白名单、工具调用 ID 唯一性及结构化输出的可解析性。
 */
function normalize(selection: AiModelSelection, raw: Json, names: Set<string>, structured: boolean): AiInferenceResult {
  const response = object(raw);
  let message: ObjectValue;
  let finish: AiInferenceResult['finishReason'];
  let inputTokens: number | null; let outputTokens: number | null;
  const openai = selection.adapter === 'openai-compatible';
  if (openai) {
    if (!Array.isArray(response.choices) || response.choices.length !== 1) fail();
    const choice = object(response.choices[0]);
    if (choice.index !== 0 || typeof choice.finish_reason !== 'string' || !['stop', 'length', 'tool_calls', 'content_filter'].includes(choice.finish_reason)) fail();
    const reasons: Record<string, AiInferenceResult['finishReason']> = { stop: 'stop', length: 'length', tool_calls: 'tool-calls', content_filter: 'content-filter' };
    const reason = reasons[String(choice.finish_reason)];
    if (!reason) fail();
    finish = reason;
    message = object(choice.message);
    const usage = response.usage === undefined || response.usage === null ? {} : object(response.usage);
    inputTokens = tokens(usage.prompt_tokens); outputTokens = tokens(usage.completion_tokens);
  } else {
    if (response.done !== true || typeof response.done_reason !== 'string' || !['stop', 'length'].includes(response.done_reason)) fail();
    finish = response.done_reason as 'stop' | 'length'; message = object(response.message);
    inputTokens = tokens(response.prompt_eval_count); outputTokens = tokens(response.eval_count);
  }
  if (message.role !== 'assistant') fail();
  const calls = message.tool_calls === undefined || message.tool_calls === null ? [] : message.tool_calls;
  if (!Array.isArray(calls) || calls.length > 32) fail();
  const ids = new Set<string>();
  const toolCalls = calls.map((raw, index) => {
    const call = object(raw); const fn = object(call.function);
    if ((openai || Object.hasOwn(call, 'type')) && call.type !== 'function') fail();
    if (typeof fn.name !== 'string' || !names.has(fn.name)) fail();
    // Ollama 不返回 call.id，此处合成稳定顺序 ID 供下一轮 tool 回填对齐。
    const id = openai ? call.id : `ollama-${index}`;
    if (typeof id !== 'string' || !id || [...id].length > 128 || ids.has(id)) fail();
    ids.add(id);
    if (openai && typeof fn.arguments !== 'string') fail();
    const args = openai ? parsed(fn.arguments as string, 64) : jsonCopy(fn.arguments, 64, 'INVALID_PROVIDER_RESPONSE');
    return { id, name: fn.name, arguments: object(args) };
  });
  if (toolCalls.length) {
    // Ollama 带工具调用时 done_reason 仍为 stop，在此统一映射为 tool-calls。
    if (openai ? finish !== 'tool-calls' : finish !== 'stop') fail();
    finish = 'tool-calls';
  }
  if (message.content !== null && typeof message.content !== 'string') fail();
  if (!openai && typeof message.content !== 'string') fail();
  if (!toolCalls.length && (typeof message.content !== 'string' || message.content.length === 0 || finish === 'tool-calls')) fail();
  const text = typeof message.content === 'string' ? message.content : '';
  // 结构化输出必须正常结束（stop）且正文可解析为 JSON 对象。
  if (structured) { if (finish !== 'stop') fail(); object(parsed(text, 64)); }
  return { text, toolCalls, finishReason: finish, usage: { inputTokens, outputTokens } };
}

/**
 * 读取并解析提供商流式响应（OpenAI SSE 或 Ollama NDJSON），实时派发文本增量回调，
 * 在流终结后将累积文本组装为标准对象并交由 `normalize` 统一校验。
 */
async function readProviderStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  selection: AiModelSelection,
  structured: boolean,
  onDelta: AiDeltaListener
): Promise<AiInferenceResult> {
  const openai = selection.adapter === 'openai-compatible';
  const decoder = new TextDecoder();
  let buffer = '';
  let bytes = 0;
  let frameBytes = 0;
  let frame: string[] = [];
  let text = '';
  let reason: Json | undefined;
  let usage: Json | undefined;
  let terminal = false;
  let final: ObjectValue | undefined;

  // 解析单个完整事件负载，拒绝流中混入 tool_calls 并将非空文本增量透传给调用方。
  async function record(payload: string) {
    if (openai && payload === '[DONE]') {
      terminal = true;
      return;
    }
    const response = object(JSON.parse(payload) as Json);
    let delta: Json | undefined;
    if (openai) {
      if (response.usage) usage = response.usage;
      if (!Array.isArray(response.choices)) fail();
      if (!response.choices.length) return;
      const choice = object(response.choices[0]);
      if (choice.index !== 0) fail();
      const fragment = object(choice.delta);
      if (fragment.tool_calls) fail();
      delta = fragment.content;
      if (choice.finish_reason != null) reason = choice.finish_reason;
    } else {
      const message = object(response.message);
      if (message.tool_calls) fail();
      delta = message.content;
      if (response.done === true) {
        terminal = true;
        final = response;
      }
    }
    if (typeof delta === 'string' && delta.length) {
      text += delta;
      await onDelta(delta);
    }
  }

  // 逐行分帧：Ollama 按单行 JSON 消费，OpenAI SSE 按 `data:` 累积至空行触发事件。
  async function line(raw: string) {
    const value = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const size = Buffer.byteLength(value);
    if (size > STREAM_FRAME_LIMIT) fail('RESPONSE_TOO_LARGE');
    if (!openai) {
      if (value.trim()) await record(value);
    } else if (!value) {
      if (frame.length) await record(frame.join('\n'));
      frame = [];
      frameBytes = 0;
    } else if (value.startsWith('data:')) {
      frameBytes += size + 1;
      if (frameBytes > STREAM_FRAME_LIMIT) fail('RESPONSE_TOO_LARGE');
      frame.push(value.slice(5).replace(/^ /, ''));
    }
  }

  try {
    while (!terminal) {
      const chunk = await reader.read();
      if (chunk.done) {
        buffer += decoder.decode();
        if (buffer) await line(buffer);
        if (openai) await line('');
        break;
      }
      bytes += chunk.value.byteLength;
      if (bytes > LIMIT) fail('RESPONSE_TOO_LARGE');
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1 && !terminal) {
        await line(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (!terminal && Buffer.byteLength(buffer) > STREAM_FRAME_LIMIT) fail('RESPONSE_TOO_LARGE');
    }
  } catch (error) {
    if (error instanceof SyntaxError) fail();
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!terminal) fail();
  const message = { role: 'assistant', content: text };
  const assembled: ObjectValue = openai
    ? { choices: [{ index: 0, finish_reason: reason ?? null, message }], usage: usage ?? null }
    : { ...final, message };
  return normalize(selection, assembled, new Set(), structured);
}

// Tool calls remain logical proposals. Only final text requests stream.
/** AI 模型推理客户端，负责安全组装 HTTP 请求、管控超时与取消并归一化模型返回。 */
export class AiInferenceTransport {
  readonly #resolver: (reference: string) => string | undefined;
  readonly #timeoutMs: number;
  constructor(resolver: (reference: string) => string | undefined = () => undefined, timeoutMs = 30000) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) fail('INVALID_REQUEST');
    this.#resolver = resolver; this.#timeoutMs = timeoutMs;
  }

  /**
   * 依据模型选型快照发起单次推理请求。
   * 强制限制请求与响应大小、拒绝重定向与压缩响应、绑定外部取消信号与内部超时定时器。
   */
  async infer(snapshot: AiModelSelection, input: unknown, signal?: AbortSignal, onDelta?: AiDeltaListener): Promise<AiInferenceResult> {
    if (signal?.aborted) fail('CANCELLED');
    const selection = { ...snapshot, capabilities: [...snapshot.capabilities] };
    let prepared: ReturnType<typeof requestBody>;
    try { prepared = requestBody(selection, input); }
    catch (error) { if (error instanceof AiTransportError) throw error; return fail('INVALID_REQUEST'); }
    const { body, tools, structured, imageBytes } = prepared;
    // 带工具定义的提案轮不走流式通道，仅纯文本生成轮允许流式推送。
    const stream = tools.size === 0 ? onDelta : undefined;
    if (stream) body.stream = true;
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > LIMIT + imageBytes) fail('INVALID_REQUEST');
    // 强制声明 Accept-Encoding: identity，便于后续精确计量未压缩响应字节上限。
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Accept-Encoding': 'identity' };
    if (selection.apiKeyEnv !== null) {
      let credential: string | undefined;
      try { credential = this.#resolver(selection.apiKeyEnv); } catch { fail('MISSING_CREDENTIAL'); }
      if (typeof credential !== 'string' || !/^[\x21-\x7e]+$/.test(credential)) fail('MISSING_CREDENTIAL');
      headers.Authorization = `Bearer ${credential}`;
    }
    let url: URL;
    try {
      url = new URL(selection.baseUrl.replace(/\/+$/, '') + (selection.adapter === 'ollama' ? '/api/chat' : '/chat/completions'));
      // 拒绝非 http/https 协议及包含凭据、查询串或片段的端点 URL。
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('INVALID_REQUEST');
    } catch { return fail('INVALID_REQUEST'); }
    // 组合外部 AbortSignal 与内部超时控制器，确保超时与客户端中止互不混淆。
    const controller = new AbortController(); let timedOut = false;
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.#timeoutMs);
    try {
      // 禁用自动重定向（redirect: 'manual'），防止 SSRF 跳转至内网或非预期目标。
      const response = await fetch(url, { method: 'POST', headers, body: encoded, redirect: 'manual', signal: controller.signal });
      if (!response.ok) { await response.body?.cancel(); fail('PROVIDER_REJECTED'); }
      const encoding = response.headers.get('content-encoding');
      if (encoding !== null && encoding.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '').toLowerCase() !== 'identity') {
        await response.body?.cancel(); fail();
      }
      const chunks: Uint8Array[] = []; let size = 0;
      const reader = response.body?.getReader();
      if (!reader) fail();
      if (stream) return await readProviderStream(reader, selection, structured, stream);
      // 非流式分支：分段读取并强制 1MB 上限，避免大响应耗尽内存。
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > LIMIT) { await reader.cancel(); fail('RESPONSE_TOO_LARGE'); }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return fail(); }
      return normalize(selection, parsed(text), tools, structured);
    } catch (error) {
      // 优先区分客户端主动取消与传输层超时，其余未知网络错误统一归类为 PROVIDER_UNAVAILABLE。
      if (signal?.aborted) return fail('CANCELLED');
      if (timedOut) return fail('TIMEOUT');
      if (error instanceof AiTransportError) throw error;
      return fail('PROVIDER_UNAVAILABLE');
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
  }
}
