/**
 * 社区情绪分析服务（SentimentFlow）客户端与进程内熔断器：
 * 负责读取情绪推理策略与环境配置、并发批量调用 LSTM 分类端点、兼容新旧响应格式解码，
 * 并在上游故障时自动熔断冷却且向主流程降级返回 null。
 */
import policy from '../../../specifications/requirements/ai-sentiment.json' with { type:'json' };

/** 归一化后的情绪分类标签类型（`negative` / `neutral` / `positive`）。 */
export type SentimentLabel = keyof typeof policy.labels;
/** 单条文本的情绪推理结果及其 `[0, 1]` 区间置信度。 */
export type SentimentSignal = {label: SentimentLabel; confidence: number};
/** 暴露给代理工具层的情绪分析契约常量。 */
export const communitySentimentTool = policy.tool;
export const sentimentSampleLimit = policy.max_samples;
export const sentimentQueueQuery = policy.queue_post_query;
export const sentimentWindowLimit = policy.sample_per_window;

/**
 * 解析并校验 SentimentFlow 运行时环境配置。
 * 要求显式开启开关、端点为不带凭据/查询串/锚点的 HTTP(S) URL，且可选令牌仅含可见 ASCII 字符。
 */
function configuredSentiment() {
  if (process.env.AI_SENTIMENTFLOW_ENABLED !== '1' || !process.env.AI_SENTIMENTFLOW_URL) return null;
  try {
    const endpoint = new URL(process.env.AI_SENTIMENTFLOW_URL);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return null;
    const token = process.env.AI_SENTIMENTFLOW_TOKEN;
    if (token && !/^[\x21-\x7e]+$/.test(token)) return null;
    return {endpoint,token};
  } catch { return null; }
}

/** 检查当前进程是否已正确配置并启用外部情绪分析服务。 */
export const sentimentEnabled = () => configuredSentiment() !== null;
/** 进程内简易熔断状态：按端点 URL 跟踪连续失败次数与冷却恢复时间戳。 */
let circuit = { endpoint:'', failures:0, retryAt:0 };

/** 将未知值收窄为普通键值对象，排除 null 与数组。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * 将上游情绪接口响应解码为标准 `SentimentSignal`。
 * 兼容 `{ data: { prediction } }`、`{ data }`、`{ label, confidence }` 及旧版整数 `score` 协议，
 * 若标签未知或置信度超出 `[0, 1]` 有限数值范围则返回 null。
 */
export function decodeSentimentSignal(value: unknown): SentimentSignal | null {
  const body = asRecord(value);
  const data = asRecord(body?.data) ?? body;
  const nested = asRecord(data?.prediction);
  const prediction = nested ?? data;
  const score = prediction?.score;
  let label: SentimentLabel | undefined;
  if (typeof prediction?.label === 'string') {
    const normalized = prediction.label.trim().toLowerCase();
    label = (Object.keys(policy.labels) as SentimentLabel[]).find(kind => policy.labels[kind].includes(normalized));
  } else if (!nested && typeof score === 'number' && Number.isInteger(score)) {
    // 兼容旧协议：顶层无 nested prediction 时按整数分值索引映射情绪标签。
    const mapped = policy.old_scores[score];
    if (mapped === 'negative' || mapped === 'neutral' || mapped === 'positive') label = mapped;
  }
  const confidence = prediction?.confidence;
  return label && typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
    ? {label,confidence} : null;
}

/**
 * 以有界字节数（`policy.max_reply_bytes`）流式读取并解码单次 HTTP 响应，
 * 防止异常大响应体占满内存，并在结束时确保取消流和释放 reader 锁。
 */
async function readReply(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('SENTIMENT_UNAVAILABLE');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > policy.max_reply_bytes) throw new Error('SENTIMENT_UNAVAILABLE');
      chunks.push(value);
    }
    return decodeSentimentSignal(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size))));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** All classifications belong to one bounded batch. The main feature can continue on null. */
// 在单次有界批次内并发分类一组文本，共享整体超时与上游取消信号。
// 熔断冷却中、任一样本非法/超长或上游调用失败时均返回 null，且除主动取消外累计熔断失败次数。
export async function classifySentimentTexts(texts: readonly string[], parent?: AbortSignal) {
  const configuration = configuredSentiment();
  if (!configuration || parent?.aborted || texts.length < 1 || texts.length > policy.max_samples ||
      texts.some(text => !text.trim() || !text.isWellFormed() || Buffer.byteLength(text) > 1600)) return null;
  const {endpoint,token} = configuration;
  // 运行时切换目标端点地址后重置熔断计数，避免旧端点故障污染新端点。
  if (circuit.endpoint !== endpoint.href) circuit = {endpoint:endpoint.href,failures:0,retryAt:0};
  const state = circuit;
  if (state.retryAt > Date.now()) return null;
  const batch = new AbortController();
  const deadline = AbortSignal.timeout(policy.timeout_ms);
  const signal = AbortSignal.any(parent ? [deadline,batch.signal,parent] : [deadline,batch.signal]);
  try {
    const predictions = await Promise.all(texts.map(async text => {
      const response = await fetch(endpoint, {
        method:'POST', signal, redirect:'error',
        headers:{'Content-Type':'application/json',Accept:'application/json',...(token ? {Authorization:`Bearer ${token}`} : {})},
        body:JSON.stringify({text,model:'lstm',return_probabilities:false,include_metadata:false}),
      });
      const reply = await readReply(response);
      if (!reply) throw new Error('SENTIMENT_UNAVAILABLE');
      return reply;
    }));
    signal.throwIfAborted();
    // 整批成功后清零失败计数并解除熔断状态。
    state.failures = 0;
    state.retryAt = 0;
    return predictions;
  } catch {
    // 批次中任一请求失败即立即中止同批其余在途请求。
    batch.abort();
    // 仅将真实上游故障计入熔断阈值，忽略调用方主动取消引起的 abort。
    if (!parent?.aborted && ++state.failures >= policy.failure_limit) {
      state.retryAt = Date.now() + policy.cooldown_ms;
    }
    return null;
  }
}
