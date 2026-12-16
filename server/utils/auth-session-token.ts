/**
 * API v2 会话 JWT 校验工具。
 * 强制限制 HMAC 对称签名算法白名单，并对载荷中的 `userId`、`type`、`sessionId`、`jti` 及时间声明执行严格校验，
 * 作为服务端会话鉴权与刷新流程的统一令牌解析入口。
 */
import jwt from 'jsonwebtoken';

/** 匹配可安全转换为数值的十进制字符串（兼容将 `userId` 序列化为字符串的跨后端令牌） */
const decimalUserId = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/**
 * 校验并解析 v2 访问令牌或刷新令牌。
 * - 密钥为空、签名无效、算法不在 HS256/HS384/HS512 之内或任一必填声明不合规时均返回 `null`；
 * - 默认要求必须存在非空 `jti`，仅当校验刷新令牌且 `allowLegacyRefresh` 为 `true` 时放行无 `jti` 的历史令牌。
 */
export function verifyV2SessionToken(
  token: string,
  secret: string,
  kind: V2AuthPayload['type'],
  { allowLegacyRefresh = false }: { allowLegacyRefresh?: boolean } = {}
): V2AuthPayload | null {
  // 防御未配置密钥导致空串验签
  if (!secret) return null;
  try {
    // 显式限定 HMAC 算法集合，阻断 `alg: none` 或非对称算法混淆攻击
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256', 'HS384', 'HS512']
    });
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const payload: Record<string, unknown> = decoded;
    const { userName, sessionId, jti, iat, exp, nbf } = payload;
    // 兼容字符串形式的 userId：先去首尾 ASCII 空白，再按十进制数字正则解析，避免 `Number('') === 0` 或十六进制解析误判
    const rawId = typeof payload.userId === 'string'
      ? payload.userId.replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, '')
      : payload.userId;
    const userId = typeof rawId === 'string' && decimalUserId.test(rawId) ? Number(rawId) : rawId;
    // 强校验正安全整数 userId、令牌类型匹配、sessionId 非空、jti 约束以及 exp/nbf 为有限数值
    if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0 ||
        payload.type !== kind || typeof sessionId !== 'string' || !sessionId ||
        ((kind === 'access' || !allowLegacyRefresh) && (typeof jti !== 'string' || !jti)) ||
        (exp !== undefined && (typeof exp !== 'number' || !Number.isFinite(exp))) ||
        (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf)))) return null;
    return {
      userId, sessionId, type: kind,
      userName: typeof userName === 'string' ? userName : undefined,
      jti: typeof jti === 'string' ? jti : undefined,
      iat: typeof iat === 'number' ? iat : undefined,
      exp: typeof exp === 'number' ? exp : undefined
    };
  } catch {
    return null;
  }
}
