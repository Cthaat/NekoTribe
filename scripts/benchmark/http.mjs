// 跨后端一致性对比（parity）与性能基准测试（benchmark）共用的轻量 HTTP JSON 客户端。
// 封装同源限制与禁用重定向的 JSON 请求、状态码断言以及认证登录夹具，并统一收敛网络与解析错误消息。

/**
 * 向目标后端发送受同源和超时保护的 JSON HTTP 请求。
 * 强制校验 path 必须以 `/` 开头且最终 URL 与 target.baseUrl 同源，禁用自动重定向以防 SSRF 或跨域泄漏鉴权头。
 */
export async function requestJson(target, { method = 'GET', path, body, token, timeoutMs = 8000, headers = {} }) {
  const url = new URL(path, target.baseUrl);
  if (!path.startsWith('/') || url.origin !== new URL(target.baseUrl).origin) {
    throw new Error('Request must stay on the configured backend.');
  }
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...headers,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error('Backend request failed or timed out.');
  }
  try {
    return { status: response.status, body: await response.json() };
  } catch {
    // 保留 HTTP 状态码附加到错误对象上，供回放观察器在非 JSON 错误页时仍能记录真实状态码
    throw Object.assign(new Error(`Backend response could not be read as JSON (HTTP ${response.status}).`), { status: response.status });
  }
}

/** 校验 HTTP 响应状态码是否严格等于期望值（默认 200），通过则返回解析后的响应体 */
export function expectStatus(response, status = 200) {
  if (response.status !== status) {
    throw new Error(`Expected HTTP ${status}, received HTTP ${response.status}.`);
  }
  return response.body;
}

/** 使用配置中的测试账号登录目标后端 `/api/v2/auth/tokens`，校验并返回完整会话凭据 */
export async function login(target, timeoutMs) {
  const { data } = expectStatus(await requestJson(target, {
    method: 'POST',
    path: '/api/v2/auth/tokens',
    body: { account: target.account, password: target.password, remember_me: true },
    timeoutMs,
  }));
  const session = {
    userId: data?.user?.user_id,
    sessionId: data?.tokens?.session_id,
    accessToken: data?.tokens?.access_token,
    refreshToken: data?.tokens?.refresh_token,
  };
  if (!Number.isSafeInteger(session.userId) || session.userId < 1 ||
      [session.sessionId, session.accessToken, session.refreshToken].some(value => typeof value !== 'string' || !value)) {
    throw new Error('Fixture login did not return an authenticated session.');
  }
  return session;
}
