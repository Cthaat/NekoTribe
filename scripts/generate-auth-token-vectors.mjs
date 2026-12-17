// Synthetic public test keys only. Does not load application configuration.
/**
 * V2 认证 JWT 编解码（AUTH-TOKEN-CODEC）单元测试向量生成脚本。
 * 使用固定时间戳与公开合成密钥，按 v2SignAccessToken/v2SignRefreshToken 规范生成覆盖多 HMAC 算法、
 * 过期/nbf 时间边界、userId 数值解析差异、遗留无 jti 刷新令牌及 alg=none 等场景的向量，
 * 输出至 specifications/scenarios/auth-tokens.json 供 Nuxt/Rust/Go 三端校验一致性。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';

// 固定合成时钟（秒）、公开测试密钥及标准访问令牌声明模板
const now = 1700000000;
const keys = {
  access: 'public-fixture-access-key-never-use-in-production-2026',
  refresh: 'public-fixture-refresh-key-never-use-in-production-2026'
};
const claims = { userId: 42, userName: '测试用户', sessionId: 'fixture-session-42', type: 'access',
  iat: now - 60, exp: now + 900, jti: 'fixture-access-jti-42' };
// 过滤 undefined 字段后按指定 HMAC 算法签发测试令牌
const sign = (payload = claims, algorithm = 'HS256', secret = keys.access) =>
  jwt.sign(Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)), secret, { algorithm });
const valid = sign();
const cases = [];
/** 追加单条 JWT 校验用例；任一场景预期通过时记录 expectedUserId=42，支持区分常规校验与轮换路径豁免。 */
function add(id, token, expectedValid, type = 'access', expectedValidForRotation) {
  cases.push({ id, type, token, expectedValid,
    ...(expectedValidForRotation === undefined ? {} : { expectedValidForRotation }),
    ...(expectedValid || expectedValidForRotation ? { expectedUserId: 42 } : {}) });
}
// 正向 HMAC 算法组（HS256/HS384/HS512 及 refresh 令牌）
add('access-hs256', valid, true);
add('access-hs384', sign(claims, 'HS384'), true);
add('access-hs512', sign(claims, 'HS512'), true);
add('refresh-hs256', sign({ ...claims, type: 'refresh', jti: 'fixture-refresh-jti-42' }, 'HS256', keys.refresh), true, 'refresh');
// 密钥不匹配、签名篡改、exp/nbf 秒级及小数秒边界与必需声明缺失组
add('wrong-key', sign(claims, 'HS256', 'other-public-fixture-key'), false);
add('tampered-signature', `${valid.slice(0, -3)}xxx`, false);
add('expired', sign({ ...claims, exp: now - 1 }), false);
add('expires-at-now', sign({ ...claims, exp: now }), false);
add('expires-fraction-after-now', sign({ ...claims, exp: now + 0.5 }), true);
add('not-before-future', sign({ ...claims, nbf: now + 1 }), false);
add('not-before-fraction-future', sign({ ...claims, nbf: now + 0.5 }), false);
add('not-before-now', sign({ ...claims, nbf: now }), true);
add('wrong-token-type', sign({ ...claims, type: 'refresh' }), false);
add('missing-session', sign({ ...claims, sessionId: undefined }), false);
add('missing-jti', sign({ ...claims, jti: undefined }), false);
// userId 合法正安全整数与跨语言字符串解析边界（允许 ASCII 空白与科学计数法，拒绝布尔/数组/十六进制/下划线/NBSP）
add('zero-user-id', sign({ ...claims, userId: 0 }), false);
add('fractional-user-id', sign({ ...claims, userId: 42.5 }), false);
add('unsafe-user-id', sign({ ...claims, userId: Number.MAX_SAFE_INTEGER + 1 }), false);
add('numeric-string-user-id', sign({ ...claims, userId: '42' }), true);
add('padded-numeric-string-user-id', sign({ ...claims, userId: ' 42 ' }), true);
add('decimal-exponent-user-id', sign({ ...claims, userId: ' 4.2e1 ' }), true);
add('boolean-user-id', sign({ ...claims, userId: true }), false);
add('array-user-id', sign({ ...claims, userId: [42] }), false);
add('hexadecimal-user-id', sign({ ...claims, userId: '0x2a' }), false);
add('hexadecimal-floating-user-id', sign({ ...claims, userId: '0x2ap0' }), false);
add('underscored-user-id', sign({ ...claims, userId: '4_2' }), false);
add('unicode-whitespace-user-id', sign({ ...claims, userId: '\u00a042' }), false);
// 刷新令牌类型/遗留无 jti 轮换豁免、无 exp/未来 iat 库兼容行为以及 alg=none/畸形/空令牌拒绝组
add('refresh-wrong-token-type', sign(claims, 'HS256', keys.refresh), false, 'refresh');
add('refresh-missing-jti', sign({ ...claims, type: 'refresh', jti: undefined }, 'HS256', keys.refresh), false, 'refresh', true);
add('refresh-numeric-session-id', sign({ ...claims, type: 'refresh', sessionId: 42 }, 'HS256', keys.refresh), false, 'refresh');
add('missing-expiration', sign({ ...claims, exp: undefined }), true);
add('future-issued-at', sign({ ...claims, iat: now + 60, exp: now + 900 }), true);
add('algorithm-none', jwt.sign(claims, null, { algorithm: 'none' }), false);
add('malformed-token', 'not.a.jwt', false);
add('empty-token', '', false);

// 汇总向量元信息与适用范围声明并落盘至 specifications/scenarios/auth-tokens.json
const output = { id: 'AUTH-TOKEN-CODEC', revision: 3, scope: 'unit-vectors-not-session-or-business-acceptance',
  generatedWith: 'Nuxt jsonwebtoken 9.0.2; signing follows v2SignAccessToken/v2SignRefreshToken', now, keys, cases,
  notes: [
    'Only public synthetic keys and identities. No application env, DB, Redis or real credentials.',
    'All three V2 backends require the expected token kind and use the same HMAC allowlist.',
    'Missing exp and future iat reflect current JWT library behavior; database session expiration/revocation is still mandatory.',
    'The refresh route and logout accept a legacy refresh JWT without jti and still require a matching database token hash.',
    'This does not settle AUTH-901..907 or prove complete authentication, cookies, login, refresh rotation or native endpoints.'
  ] };
mkdirSync(new URL('../specifications/scenarios/', import.meta.url), { recursive: true });
writeFileSync(new URL('../specifications/scenarios/auth-tokens.json', import.meta.url), JSON.stringify(output, null, 2) + '\n');
console.log(JSON.stringify({ cases: cases.length, scope: output.scope }));
