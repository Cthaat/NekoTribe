// server/utils/auth.ts
/**
 * 开发与原型测试阶段使用的伪造令牌工具（格式为 `fake-jwt-for-user-<userId>`）。
 * 仅用于模拟鉴权流程，不具备密码学签名保护；生产环境真实 JWT 校验请使用 `jwt.ts` 或 `auth-session-token.ts`。
 */

/**
 * 伪造的 JWT 验证函数
 * 在真实应用中，使用 'jsonwebtoken' 库并验证签名
 * @param token - 客户端传来的令牌
 * @returns 如果令牌有效，返回 userId，否则返回 null
 */
export function verifyTokenAndGetUserId(
  token: string
): string | null {
  // 仅接受满足固定模拟前缀的字符串令牌，拒绝其他类型或格式
  if (
    typeof token !== 'string' ||
    !token.startsWith('fake-jwt-for-user-')
  ) {
    return null;
  }
  // 简单地从令牌中提取 userId（尾段为空串时归一化为 null）
  const userId = token.split('-').pop();
  return userId || null;
}

/**
 * 伪造的 JWT 生成函数
 * @param userId - 用户ID
 * @returns 一个模拟的 JWT
 */
export function generateFakeToken(userId: string): string {
  return `fake-jwt-for-user-${userId}`;
}
