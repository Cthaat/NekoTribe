/**
 * V2 会话吊销（AUTH-SESSION-REVOCATION）跨后端 HTTP/JWT 测试向量生成脚本。
 * 复用 auth-tokens.json 中的合成访问令牌，结合隔离的 5 状态会话基线生成 SESSION-R001..R029，
 * 覆盖单会话/他端批量吊销、自吊销清 Cookie、鉴权头/Cookie 解析边界与数据库故障注入场景，
 * 写出至 specifications/scenarios/auth-session-revocation.json。
 */
import { readFileSync, writeFileSync } from 'node:fs';
// 复用已生成的 JWT 测试向量中的标准 HS256 访问令牌与基准时钟
const tokens = JSON.parse(readFileSync(new URL('../specifications/scenarios/auth-tokens.json', import.meta.url)));
const token = tokens.cases.find(item => item.id === 'access-hs256').token;
const current = 'fixture-session-42';
const now = tokens.now;
// 隔离会话存储初始基线：涵盖当前会话、同用户活跃/已过期/已吊销会话以及异用户会话
const sessions = [
  { sessionId: current, userId: 42, accessJti: 'fixture-access-jti-42', accessExpiresAt: now + 900, revokedAt: null, lastAccessedAt: now - 60 },
  { sessionId: 'peer', userId: 42, accessJti: 'peer-jti', accessExpiresAt: now + 900, revokedAt: null, lastAccessedAt: now - 60 },
  { sessionId: 'expired', userId: 42, accessJti: 'expired-jti', accessExpiresAt: now - 1, revokedAt: null, lastAccessedAt: now - 60 },
  { sessionId: 'foreign', userId: 7, accessJti: 'foreign-jti', accessExpiresAt: now + 900, revokedAt: null, lastAccessedAt: now - 60 },
  { sessionId: 'revoked', userId: 42, accessJti: 'revoked-jti', accessExpiresAt: now + 900, revokedAt: now - 10, lastAccessedAt: now - 60 }
];
const prefix = '/api/v2/auth/sessions/';
// 构造 V2 统一 API 响应信封
const envelope = (code, message, data = null) => ({ code, message, data, meta: null });
const cases = [];
/** 生成默认成功的 DELETE 会话吊销用例，并允许通过 change 回调改写请求、初始会话集或预期结果。 */
function add(id, target, change = () => {}) {
  const item = structuredClone({
    id, sessions,
    requests: [{ method: 'DELETE', path: prefix + target, headers: { authorization: `Bearer ${token}` },
      expectedStatus: 200, expectedEnvelope: envelope(200, 'session revoked'), expectedClearedCookies: [] }],
    expectedTouches: 1, expectedRevokes: 1,
    expectedRevokedSessionIds: ['revoked', target].sort(), expectedTouchedSessionIds: [current]
  });
  change(item); cases.push(item);
}
/** 将用例调整为拒绝响应（401 未认证或 404 会话不存在），并同步预期数据库触达（touch）与吊销计数。 */
function deny(item, status = 401, message = 'Token无效或已过期', beforeTouch = false) {
  item.requests[0].expectedStatus = status;
  item.requests[0].expectedEnvelope = envelope(status === 401 ? 40101 : 40401, message);
  item.expectedRevokedSessionIds = ['revoked'];
  if (status === 401) { item.expectedRevokes = 0; item.expectedTouchedSessionIds = []; }
  if (beforeTouch) item.expectedTouches = 0;
}
// R001-R008：单会话吊销（同伴/异用户/不存在/已吊销/已过期）、吊销当前会话并验证清 Cookie 与二次拒访、批量吊销 others（有/无目标）
add('SESSION-R001', 'peer');
add('SESSION-R002', 'foreign', x => deny(x, 404, '会话不存在'));
add('SESSION-R003', 'missing', x => deny(x, 404, '会话不存在'));
add('SESSION-R004', 'revoked', x => deny(x, 404, '会话不存在'));
add('SESSION-R005', 'expired');
add('SESSION-R006', current, x => {
  x.requests[0].expectedClearedCookies = ['access_token', 'refresh_token'];
  x.requests.push({ method: 'DELETE', path: prefix + 'peer', headers: { authorization: `Bearer ${token}` }, expectedStatus: 401,
    expectedEnvelope: envelope(40101, 'Token无效或已过期'), expectedClearedCookies: [] });
  x.expectedTouches = 2;
});
add('SESSION-R007', 'others', x => {
  x.requests[0].expectedEnvelope = envelope(200, 'other sessions revoked', { revoked_count: 2 });
  x.expectedRevokedSessionIds = ['expired', 'peer', 'revoked'];
});
add('SESSION-R008', 'others', x => {
  x.sessions = x.sessions.filter(row => !['peer', 'expired'].includes(row.sessionId));
  x.requests[0].expectedEnvelope = envelope(200, 'other sessions revoked', { revoked_count: 0 });
  x.expectedRevokedSessionIds = ['revoked'];
});
// R009-R015：无凭证/无效令牌前置拒绝，以及会话已被吊销/jti 轮换/归属不符/过期/缺失时的数据库态拒绝
add('SESSION-R009', 'peer', x => { x.requests[0].headers = {}; deny(x, 401, '请先登录', true); });
add('SESSION-R010', 'peer', x => { x.requests[0].headers.authorization = 'Bearer bad-fixture-token'; deny(x, 401, undefined, true); });
add('SESSION-R011', 'peer', x => { x.sessions[0].revokedAt = now - 1; deny(x); x.expectedRevokedSessionIds = [current, 'revoked'].sort(); });
add('SESSION-R012', 'peer', x => { x.sessions[0].accessJti = 'rotated-jti'; deny(x); });
add('SESSION-R013', 'peer', x => { x.sessions[0].userId = 7; deny(x); });
add('SESSION-R014', 'peer', x => { x.sessions[0].accessExpiresAt = now; deny(x); });
add('SESSION-R015', 'peer', x => { x.sessions = x.sessions.slice(1); deny(x); });
// R016-R021：Cookie 与 Authorization 头回退/编码解析边界，以及路径参数百分比编码（%70eer/%6fthers）不解码绕过
add('SESSION-R016', 'peer', x => { x.requests[0].headers.cookie = 'access_token=bad-fixture-token'; deny(x, 401, undefined, true); });
add('SESSION-R017', 'peer', x => { x.requests[0].headers.cookie = 'access_token='; });
add('SESSION-R018', 'peer', x => { x.requests[0].headers.authorization = token; });
add('SESSION-R019', 'peer', x => { x.requests[0].headers = { cookie: `access_token=${token.replaceAll('.', '%2E')}` }; });
add('SESSION-R020', '%70eer', x => deny(x, 404, '会话不存在'));
add('SESSION-R021', '%6fthers', x => deny(x, 404, '会话不存在'));
// R022-R029：touch/revoke 数据库故障注入、大小写不敏感 Bearer 前缀、重复吊销返回 404、引号/同名重复/多头 Cookie 解析语义
add('SESSION-R022', 'peer', x => { x.fault = 'touch'; deny(x); });
add('SESSION-R023', 'peer', x => {
  x.fault = 'revoke'; x.requests[0].expectedStatus = 500; x.requests[0].expectedEnvelope = envelope(50001, '服务器内部错误');
  x.expectedRevokedSessionIds = ['revoked'];
});
add('SESSION-R024', 'peer', x => {
  x.requests[0].headers.authorization = `bEaReR ${tokens.cases.find(item => item.id === 'access-hs512').token}`;
});
add('SESSION-R025', 'peer', x => {
  x.requests.push({ ...structuredClone(x.requests[0]), expectedStatus: 404, expectedEnvelope: envelope(40401, '会话不存在') });
  x.expectedTouches = 2; x.expectedRevokes = 2;
});
add('SESSION-R026', 'peer', x => { x.requests[0].headers = { cookie: `access_token="${token}"` }; });
add('SESSION-R027', 'peer', x => {
  x.requests[0].headers = { cookie: `access_token=; access_token=${token}` };
  deny(x, 401, '请先登录', true);
});
add('SESSION-R028', 'peer', x => { x.requests[0].headers.cookie = 'access_token=; access_token=bad-fixture-token'; });
add('SESSION-R029', 'peer', x => {
  x.requests[0].headers = { authorization: 'Bearer bad-fixture-token' };
  x.requests[0].cookieFields = ['harmless=1', `access_token=${token}`];
});
// 写出完整的会话吊销测试向量文件
writeFileSync(new URL('../specifications/scenarios/auth-session-revocation.json', import.meta.url), `${JSON.stringify({
  id: 'AUTH-SESSION-REVOCATION', revision: 1, scope: 'HTTP and JWT with isolated Oracle boundary; not real database or native full-auth acceptance',
  now, keys: tokens.keys, cases
}, null, 2)}\n`);
