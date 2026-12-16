// 可观测性与 Prometheus 指标采集模块：
// 基于共享契约 `specifications/requirements/observability.json` 维护进程内指标注册表，
// 负责关联 ID 规范化、/metrics 端点恒定时间鉴权、HTTP/缓存/AI 指标累计以及 Prometheus 文本渲染。
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import contract from '../../specifications/requirements/observability.json';
import { channelDigestDraftEnabled, postSummaryDraftEnabled, translationDraftEnabled } from './translation-draft';

// 契约约定的请求关联 ID 正则、HTTP 方法白名单与直方图耗时分桶上限（秒）
const requestIdPattern = new RegExp(contract.requestIdPattern);
const methods = new Set(contract.httpMethods);
const buckets = contract.bucketsSeconds;

/** 支持统计可观测指标的 AI 操作枚举（含 B23 草案阶段功能）。 */
export type AiOperation = 'knowledge_answer' | 'writing_draft' | 'group_draft' | 'moderation_advice' | 'image_description' | 'translation' | 'post_summary' | 'channel_digest';
type AiResult = 'success' | 'failure' | 'cancelled';
type CacheResult = 'hit' | 'miss' | 'degraded';

/** 进程内累积型直方图数据结构，对应 Prometheus histogram 的 bucket/count/sum。 */
interface Histogram {
  bins: number[];
  count: number;
  sum: number;
}

/** 按归一化 HTTP 方法与状态码分桶的请求指标序列。 */
interface HttpSeries extends Histogram {
  method: string;
  status: number;
}

/** Prometheus 指标接口的 Content-Type 响应头值。 */
export const metricsContentType = contract.contentType;

/**
 * 规范化请求关联 ID：仅当入参整串完全匹配契约正则时透传，否则生成新 UUID 防止日志污染。
 */
export function correlationId(value: string | undefined | null): string {
  return value && requestIdPattern.exec(value)?.[0] === value ? value : randomUUID();
}

/**
 * 校验指标抓取端点的 Bearer Token 权限：
 * - 未配置服务端 token 时返回 404 以隐藏指标接口；
 * - 对入参与配置 token 先做 SHA-256 摘要再恒定时间比对，避免长度差异泄漏或计时侧信道攻击。
 */
export function metricsStatus(token: string | undefined, authorization: string | string[] | undefined): 200 | 401 | 404 {
  if (!token) return 404;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return 401;
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(authorization.slice(7)), digest(token)) ? 200 : 401;
}

/** 创建一个所有分桶计数归零的新直方图实例。 */
function newHistogram(): Histogram {
  return { bins: buckets.map(() => 0), count: 0, sum: 0 };
}

/** 向累积直方图写入一次耗时采样（单位：秒），所有 `le >= seconds` 的分桶均递增 1。 */
function observe(series: Histogram, seconds: number): void {
  series.count++;
  series.sum += seconds;
  buckets.forEach((limit, index) => {
    if (seconds <= limit) series.bins[index]!++;
  });
}

/** 将单个直方图序列格式化为 Prometheus 标准的 `_bucket`、`+Inf`、`_count`、`_sum` 行集合。 */
function histogramLines(name: string, labels: string, series: Histogram): string[] {
  const lines = buckets.map((limit, index) => `${name}_bucket{${labels},le="${limit}"} ${series.bins[index]}`);
  return [...lines, `${name}_bucket{${labels},le="+Inf"} ${series.count}`,
    `${name}_count{${labels}} ${series.count}`, `${name}_sum{${labels}} ${series.sum}`];
}

// 进程内指标存储：按 method/status 聚合 HTTP 请求，按结果分类统计 Redis 读取与 AI 调用
const httpSeries = new Map<string, HttpSeries>();
const redisReads: Record<CacheResult, number> = { hit: 0, miss: 0, degraded: 0 };
// The separate draft can be exercised before its operation enters the shared contract.
// 在契约定义的基础 AI 操作集合上，按环境开关补充 B23 草案阶段的 AI 指标序列
const aiOperations = new Set(contract.aiOperations);
if (translationDraftEnabled()) aiOperations.add('translation');
if (postSummaryDraftEnabled()) aiOperations.add('post_summary');
if (channelDigestDraftEnabled()) aiOperations.add('channel_digest');
const aiSeries = new Map([...aiOperations].map(operation => [operation, {
  duration: newHistogram(), results: { success: 0, failure: 0, cancelled: 0 }, quotaRejections: 0
}]));

/**
 * 记录一次 HTTP 请求的状态码与耗时。
 * 过滤非法状态码，并将不在契约白名单内的 HTTP 方法折叠为 `OTHER` 以避免高基数内存膨胀。
 */
export function observeHttp(method: string, status: number, seconds: number): void {
  if (!Number.isInteger(status) || status < 100 || status > 599) return;
  const boundedMethod = methods.has(method) ? method : 'OTHER';
  const key = `${boundedMethod}/${status}`;
  let series = httpSeries.get(key);
  if (!series) {
    series = { method: boundedMethod, status, ...newHistogram() };
    httpSeries.set(key, series);
  }
  observe(series, seconds);
}

/** 记录一次 Redis 缓存读取结果（命中、未命中或异常降级）。 */
export function observeCacheRead(result: CacheResult): void {
  redisReads[result]++;
}

/** 记录一次 AI 操作的结果计数、耗时直方图与配额拒绝次数。 */
export function observeAi(operation: AiOperation, result: AiResult, seconds: number, quotaRejected: boolean): void {
  const series = aiSeries.get(operation)!;
  series.results[result]++;
  if (quotaRejected) series.quotaRejections++;
  observe(series.duration, seconds);
}

/**
 * 汇总实时连接池/WebSocket 指标及累计样本，渲染符合 Prometheus 文本格式的完整指标快照。
 */
export function renderMetrics(pool: { open: number; inUse: number }, sockets: { connections: number; channels: number }): string {
  // 按契约预填充所有 metric family 的 `# TYPE` 声明行，确保空样本时也维持协议完整性
  const metrics: Record<string, string[]> = {};
  for (const [name, { type }] of Object.entries(contract.metricFamilies)) {
    metrics[name] = [`# TYPE ${name} ${type}`];
  }
  const append = (name: keyof typeof contract.metricFamilies, ...samples: string[]) => metrics[name]!.push(...samples);
  for (const series of httpSeries.values()) {
    const labels = `method="${series.method}",status="${series.status}"`;
    append('nekotribe_http_requests_total', `nekotribe_http_requests_total{${labels}} ${series.count}`);
    append('nekotribe_http_request_duration_seconds', ...histogramLines('nekotribe_http_request_duration_seconds', labels, series));
  }
  // 推导空闲连接数并钳制下界为 0，避免并发快照瞬间出现负值
  for (const [state, value] of Object.entries({ open: pool.open, in_use: pool.inUse, idle: Math.max(0, pool.open - pool.inUse) })) {
    append('nekotribe_oracle_pool_connections', `nekotribe_oracle_pool_connections{state="${state}"} ${value}`);
  }
  for (const [result, value] of Object.entries(redisReads)) {
    append('nekotribe_redis_operations_total', `nekotribe_redis_operations_total{result="${result}"} ${value}`);
  }
  append('nekotribe_websocket_connections', `nekotribe_websocket_connections ${sockets.connections}`);
  append('nekotribe_websocket_channels', `nekotribe_websocket_channels ${sockets.channels}`);
  for (const [operation, series] of aiSeries) {
    const labels = `operation="${operation}"`;
    for (const [result, value] of Object.entries(series.results)) {
      append('nekotribe_ai_requests_total', `nekotribe_ai_requests_total{${labels},result="${result}"} ${value}`);
    }
    append('nekotribe_ai_request_duration_seconds', ...histogramLines('nekotribe_ai_request_duration_seconds', labels, series.duration));
    append('nekotribe_ai_quota_rejections_total', `nekotribe_ai_quota_rejections_total{${labels}} ${series.quotaRejections}`);
  }
  return Object.values(metrics).flat().join('\n') + '\n';
}
