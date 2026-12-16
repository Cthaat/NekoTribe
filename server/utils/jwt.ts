// server/utils/jwt.ts
/**
 * 通用 JWT 签发、验证与凭证提取工具（面向传统/WebSocket 认证路径）。
 * 使用 Nuxt `runtimeConfig.accessSecret` 统一校验固定签发方（`NekoTribe`）与受众（`NekoTribe-Users`），
 * 提供 7 天访问令牌、30 天刷新令牌的签发校验，以及 HTTP Authorization 头和查询参数提取。
 */
import jwt from 'jsonwebtoken';
import type { Secret, SignOptions } from 'jsonwebtoken';

const runtimeConfig = useRuntimeConfig();

/**
 * 读取 JWT 签名密钥；若未配置 `ACCESS_SECRET` 则立即抛错，防止以空密钥签发或验证令牌。
 */
function jwtSecret(): Secret {
  const secret = String(runtimeConfig.accessSecret || '');
  if (!secret) {
    throw new Error('ACCESS_SECRET is not configured');
  }

  return secret;
}

/**
 * 用户信息接口
 */
export interface UserPayload {
  userId: string;
  username: string;
  email?: string;
  roles?: string[];
}

/**
 * 生成 JWT Token
 */
export function generateToken(
  payload: UserPayload
): string {
  return jwt.sign(payload, jwtSecret(), {
    expiresIn: '7d',
    issuer: 'NekoTribe',
    audience: 'NekoTribe-Users'
  });
}

/**
 * 验证 JWT Token
 */
export function verifyToken(
  token: string
): UserPayload | null {
  try {
    const decoded = jwt.verify(token, jwtSecret(), {
      issuer: 'NekoTribe',
      audience: 'NekoTribe-Users'
    }) as UserPayload;
    return decoded;
  } catch (error) {
    console.error('JWT 验证失败:', error);
    return null;
  }
}

/**
 * 从请求头中提取 Token
 */
export function extractTokenFromHeader(
  authHeader: string | undefined
): string | null {
  if (!authHeader) return null;

  // 支持 "Bearer <token>" 格式
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (match) {
    return match[1] ?? null;
  }

  // 也支持直接传递 token（兼容未带 Bearer 前缀的旧客户端）
  return authHeader;
}

/**
 * 从查询参数中提取 Token (用于 WebSocket 连接)
 */
export function extractTokenFromQuery(
  query: Record<string, unknown>
): string | null {
  // 优先读取 `token`，缺省时回退到 `access_token`
  const token = query.token ?? query.access_token;
  return typeof token === 'string' ? token : null;
}

/**
 * 生成刷新 Token
 */
export function generateRefreshToken(
  payload: UserPayload
): string {
  // 注入 `type: 'refresh'` 声明，便于校验阶段与普通访问令牌区分
  const refreshPayload = { ...payload, type: 'refresh' };
  const options: SignOptions = {
    expiresIn: '30d',
    issuer: 'NekoTribe',
    audience: 'NekoTribe-Users'
  };

  return jwt.sign(refreshPayload, jwtSecret(), options);
}

/**
 * 验证刷新 Token
 */
export function verifyRefreshToken(
  token: string
): UserPayload | null {
  try {
    const decoded = jwt.verify(token, jwtSecret(), {
      issuer: 'NekoTribe',
      audience: 'NekoTribe-Users'
    }) as UserPayload & { type: string };

    // 强制校验载荷类型必须为 refresh，阻止拿普通访问令牌冒充刷新令牌
    if (decoded.type !== 'refresh') {
      return null;
    }

    // 移除 type 字段返回用户信息
    const { type, ...userPayload } = decoded;
    return userPayload as UserPayload;
  } catch (error) {
    console.error('刷新 Token 验证失败:', error);
    return null;
  }
}
