/**
 * HTTP 请求头辅助工具。
 * 在不修改原始 headers 对象的前提下，为 V2 API 请求补齐默认的 `Accept: application/json` 响应协商头。
 */

/**
 * 返回附加默认 JSON Accept 头的请求头副本；若入参已包含任意大小写形式的 `Accept` 头则保持原值不覆盖。
 */
export function withJsonAccept(
  headers: Readonly<Record<string, string>> = {}
): Record<string, string> {
  const result = { ...headers };
  // HTTP 头名大小写不敏感，先做全小写比对避免重复注入 Accept。
  if (
    !Object.keys(result).some(
      key => key.toLowerCase() === 'accept'
    )
  ) {
    result.Accept = 'application/json';
  }
  return result;
}
