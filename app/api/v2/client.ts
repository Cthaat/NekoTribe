// API v2 前端统一请求基础层：在 composables/useApi 的 apiFetch 之上封装标准信封类型、
// 数据解包、AI SSE 流式切换以及分页结果转换，供 app/api/v2/ 下全部业务模块复用。
import {
  apiFetch,
  type ApiFetchBody
} from '@/composables/useApi';
import type {
  V2ApiResponse,
  V2ApiMeta,
  V2PagedResult,
  V2Primitive
} from '@/types/v2';
import { readAiStream, type GenerationDelta } from './ai-stream';

// 允许出现在 URL 查询参数中的标量或只读标量数组类型
export type V2QueryValue =
  | V2Primitive
  | undefined
  | ReadonlyArray<V2Primitive>;

export type V2QueryParams = Record<string, V2QueryValue>;
export type V2RequestBody = ApiFetchBody;

// V2 API 统一请求配置；传入 onDelta 时由 v2RequestData 自动协商为 SSE 流式读取
export interface V2RequestOptions<
  TBody extends V2RequestBody = undefined,
  TQuery extends V2QueryParams = Record<never, never>
> {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: TBody;
  query?: TQuery;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
  onDelta?: GenerationDelta;
}

// 发起 V2 HTTP 请求并返回完整信封（包含 code、message、data、meta），适用于需要读取分页或回执元数据的场景
export async function v2Request<
  TData,
  TBody extends V2RequestBody = undefined,
  TQuery extends V2QueryParams = Record<never, never>
>(
  path: string,
  options: V2RequestOptions<TBody, TQuery> = {}
): Promise<V2ApiResponse<TData>> {
  return await apiFetch<V2ApiResponse<TData>>(path, {
    method: options.method,
    body: options.body,
    query: options.query,
    headers: options.headers,
    signal: options.signal,
    redirect: options.redirect
  });
}

// 发起 V2 请求并直接返回拆包后的 data 载荷；若提供 onDelta，则自动切换为 text/event-stream 流式消费
export async function v2RequestData<
  TData,
  TBody extends V2RequestBody = undefined,
  TQuery extends V2QueryParams = Record<never, never>
>(
  path: string,
  options: V2RequestOptions<TBody, TQuery> = {}
): Promise<TData> {
  if (options.onDelta) {
    // 流式 AI 生成强制禁用缓存与重定向，并附加 Accept: text/event-stream 协商 SSE 响应
    const stream = await apiFetch<ReadableStream<Uint8Array>, 'stream'>(path, {
      method: options.method, body: options.body, query: options.query,
      signal: options.signal, headers: { ...options.headers, Accept: 'text/event-stream' },
      responseType: 'stream', cache: 'no-store', redirect: 'error'
    });
    return readAiStream<TData>(stream, options.onDelta);
  }
  const response = await v2Request<TData, TBody, TQuery>(
    path,
    options
  );
  return response.data;
}

// 将 V2 数组信封统一转换为前端分页列表结构 { items, meta }
export function toV2PagedResult<T>(
  response: V2ApiResponse<T[]>
): V2PagedResult<T> {
  return {
    items: response.data,
    meta: response.meta
  };
}

// 兜底规范化可空的响应 meta 对象，避免调用方判空分散
export function v2SummaryMeta(
  meta: V2ApiMeta | null
): V2ApiMeta {
  return meta ?? {};
}

