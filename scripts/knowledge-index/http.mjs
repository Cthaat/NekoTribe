/**
 * 知识库索引服务共用的受限 JSON HTTP 工具。
 * 强制禁止重定向以防 SSRF/凭据外泄，支持外部 AbortSignal 与单请求超时合成，
 * 并通过流式字节上限与严格 UTF-8 解码防范超大响应或畸形字节。
 */
/** 流式读取 HTTP 请求/响应体并在不超过 limit 字节的前提下按严格 UTF-8 解析为 JSON。 */
export async function readJson(body, limit) {
  if (!body) throw Error('INVALID_RESPONSE');
  const pieces = [];
  let received = 0;
  for await (const chunk of body) {
    received += chunk.length;
    if (received > limit) throw Error('BODY_TOO_LARGE');
    pieces.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(Buffer.concat(pieces)));
}

/** 发起禁用重定向的 JSON HTTP 请求：404 映射为 NOT_FOUND，其余非 2xx 取消响应体并抛 DEPENDENCY_UNAVAILABLE。 */
export async function requestJson(url, { method='GET', body, headers, signal, timeout=10000, limit=65536 } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(url, {
    method, redirect:'error',
    headers:{ accept:'application/json', ...(body === undefined ? {} : {'content-type':'application/json'}), ...headers },
    ...(body === undefined ? {} : {body:JSON.stringify(body)}),
    // 将调用方取消信号与单次超时合并，任一触发即立即中止请求
    signal:signal ? AbortSignal.any([deadline,signal]) : deadline,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Error(response.status === 404 ? 'NOT_FOUND' : 'DEPENDENCY_UNAVAILABLE');
  }
  return readJson(response.body, limit);
}
