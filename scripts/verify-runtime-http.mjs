// 一次性测试栈核心 HTTP API、认证轮换、WebSocket 心跳、帖子/媒体流程与 CORS 预检端到端验收脚本。
// 安全护栏：强制要求 `NEKO_RUNTIME_TEST_DISPOSABLE=true` 且目标 URL 不含内嵌凭据、路径为根路径，防止误打生产或非测试环境。
// Writes fixture posts/media. Run only against the explicitly disposable test stack.
import assert from 'node:assert/strict';
const base = process.env.NEKO_RUNTIME_TEST_BASE;
const password = process.env.NEKO_RUNTIME_TEST_PASSWORD;
if (process.env.NEKO_RUNTIME_TEST_DISPOSABLE !== 'true' || !base || !password) {
  throw new Error('Explicit disposable test base and fixture password are required.');
}
const endpoint = new URL(base);
assert(['http:', 'https:'].includes(endpoint.protocol));
assert(!endpoint.username && !endpoint.password && endpoint.pathname === '/');
const observations = [];
let access; let refresh;
// 封装带 30s 超时、JSON/FormData 自适应与状态码断言的请求助手，同时记录观测轨迹。
async function request(path, { method = 'GET', body, status = 200, authenticated = true } = {}) {
  const multipart = body instanceof FormData;
  const response = await fetch(new URL(path, endpoint), {
    method, signal: AbortSignal.timeout(30000), headers: {
      Accept: 'application/json',
      ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
      ...(authenticated && access ? { Authorization: `Bearer ${access}` } : {})
    }, ...(body ? { body: multipart ? body : JSON.stringify(body) } : {})
  });
  const value = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${value.message ?? value.statusMessage ?? 'unexpected status'}`);
  if (status === 200 && path.startsWith('/api/v2/')) assert.equal(value.code, 200);
  observations.push(`${method} ${path} -> ${status}`);
  return { response, value };
}
// 阶段一：健康检查、未认证 401/40101 业务码断言，以及登录签发 access/refresh 令牌与 HttpOnly Cookie。
await request('/api/health', { authenticated: false });
const unauthorized = await request('/api/v2/users/me', { status: 401, authenticated: false });
assert.equal(unauthorized.value.data.code, 40101);
const login = await request('/api/v2/auth/tokens', { method: 'POST', authenticated: false,
  body: { account: 'runtime_t16', password } });
assert(login.value.data.tokens.access_token && login.value.data.tokens.refresh_token);
assert(login.response.headers.getSetCookie().some(cookie => cookie.startsWith('access_token=')));
access = login.value.data.tokens.access_token; refresh = login.value.data.tokens.refresh_token;
const me = await request('/api/v2/users/me');
assert.equal(me.value.data.username, 'runtime_t16');
// Rust's current HTTP compatibility entry deliberately uses a separate Nuxt
// WebSocket origin (or the common gateway), as documented in runtime-addresses.
const wsUrl = new URL('/_ws', process.env.NEKO_RUNTIME_TEST_WS_BASE ?? endpoint);
assert(!wsUrl.username && !wsUrl.password);
assert(['http:', 'https:', 'ws:', 'wss:'].includes(wsUrl.protocol));
wsUrl.protocol = ['https:', 'wss:'].includes(wsUrl.protocol) ? 'wss:' : 'ws:';
wsUrl.searchParams.set('token', access);
// 阶段二：建立带令牌参数的 WebSocket 连接，验证欢迎通知到达后再发送 `ping` 并收到 `pong`。
await new Promise((resolve, reject) => {
  const socket = new WebSocket(wsUrl);
  let connected = false;
  let settled = false;
  const timer = setTimeout(() => finish(new Error('Authenticated WebSocket ping timed out')), 15000);
  function finish(error) {
    if (settled) return;
    settled = true;
    clearTimeout(timer); socket.close();
    if (error) reject(error); else resolve();
  }
  socket.addEventListener('error', () => finish(new Error('Authenticated WebSocket failed')));
  socket.addEventListener('message', event => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'system_notification' && message.data?.message === 'WebSocket connected') {
        connected = true; socket.send(JSON.stringify({ type: 'ping' }));
      }
      if (message.type === 'pong') { assert(connected); finish(); }
    } catch { finish(new Error('Unexpected WebSocket response')); }
  });
});
observations.push('authenticated WebSocket welcome and ping/pong');
// 阶段三：校验核心只读接口与帖子全生命周期（创建、部分 PATCH、空 PATCH 幂等、PUT 清空标签、匿名读取）。
await request('/api/v2/users/me/settings');
await request('/api/v2/notifications');
await request('/api/v2/groups');
const marker = `T16 ${Date.now()}`;
const created = await request('/api/v2/posts', { method: 'POST', body: { content: marker, visibility: 'public', tag_names: ['t16-fixture'] } });
const postId = created.value.data.post_id;
assert(Number.isSafeInteger(postId));
const updated = await request(`/api/v2/posts/${postId}`, { method: 'PATCH', body: { content: `${marker} updated` } });
assert.equal(updated.value.data.content, `${marker} updated`);
assert.equal(updated.value.data.visibility, 'public');
assert(updated.value.data.tags.includes('t16-fixture'));
const unchanged = await request(`/api/v2/posts/${postId}`, { method: 'PATCH', body: {} });
assert.equal(unchanged.value.data.content, `${marker} updated`);
const cleared = await request(`/api/v2/posts/${postId}`, { method: 'PUT', body: { tag_names: [] } });
assert.equal(cleared.value.data.tags.length, 0);
assert.equal(cleared.value.data.content, `${marker} updated`);
await request(`/api/v2/posts/${postId}`, { authenticated: false });
// 阶段四：上传 1x1 透明 PNG 验证媒体持久化与公网直链读取，并将其挂载到前述测试帖子。
const upload = new FormData();
upload.set('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ8sAAAAASUVORK5CYII=', 'base64')], { type: 'image/png' }), 't16.png');
const media = await request('/api/v2/media', { method: 'POST', body: upload });
assert(Number.isSafeInteger(media.value.data.media_id));
const file = await fetch(new URL(media.value.data.public_url, endpoint), { signal: AbortSignal.timeout(15000) });
assert.equal(file.status, 200); assert.match(file.headers.get('content-type'), /image\/png/);
assert((await file.arrayBuffer()).byteLength > 0);
observations.push('uploaded image publicly readable');
const attached = await request(`/api/v2/posts/${postId}`, { method: 'PATCH', body: { media_ids: [media.value.data.media_id] } });
assert(attached.value.data.media.some(item => item.media_id === media.value.data.media_id));
// 阶段五：校验刷新令牌轮换、登出吊销后旧令牌立即返回 401，以及带凭据 CORS 预检精确回显允许来源。
const refreshed = await request('/api/v2/auth/tokens/current', { method: 'PATCH', authenticated: false, body: { refresh_token: refresh } });
access = refreshed.value.data.access_token; refresh = refreshed.value.data.refresh_token;
assert(access && refresh);
await request('/api/v2/users/me');
await request('/api/v2/auth/tokens/current', { method: 'DELETE', body: { refresh_token: refresh } });
await request('/api/v2/users/me', { status: 401 });
const preflight = await fetch(new URL('/api/v2/posts', endpoint), { method: 'OPTIONS', headers: {
  Origin: 'http://127.0.0.1:30004', 'Access-Control-Request-Method': 'PATCH',
  'Access-Control-Request-Headers': 'authorization,content-type,x-request-id,x-client-platform,x-device-fingerprint,x-device-info'
}, signal: AbortSignal.timeout(15000) });
assert([200, 204].includes(preflight.status));
assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:30004');
assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
observations.push('credentialed CORS preflight uses exact allowed origin');
console.log(JSON.stringify({ base: endpoint.origin, webSocketBase: wsUrl.origin, observations, postId, mediaId: media.value.data.media_id }));
