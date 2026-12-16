/**
 * AI 接口配额限流（HTTP 429）响应解析工具。
 *
 * 职责与核心流程：
 * - 供 AI 写作/知识问答控制器与相关组件在请求失败时识别限流错误；
 * - 解析 `Retry-After` 响应头，约束返回 1~60 秒合法整数倒计时，异常或缺失时回退为 `0`（表示已限流但无精确秒数）。
 */

/**
 * 判断错误是否为 HTTP 429 限流异常并提取建议重试秒数。
 *
 * @param error 网络或业务请求抛出的未知异常对象（兼容 `statusCode` 与 `status` 字段）。
 * @returns 非 429 错误返回 `null`；429 错误返回 1~60 的整数秒数，若头信息无效则返回 `0`。
 */
export function aiQuotaRetry(error: unknown): number | null {
  const failure = error as {
    statusCode?: number;
    status?: number;
    response?: { headers?: Headers };
  } | null;
  // 兼容 ofetch（statusCode）与标准 Fetch/HTTP（status）错误形态
  if ((failure?.statusCode ?? failure?.status) !== 429) return null;
  // 仅采信 1~60 秒范围内的整数 Retry-After，避免展示异常倒计时数值
  const seconds = Number(failure?.response?.headers?.get('Retry-After'));
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 60 ? seconds : 0;
}
