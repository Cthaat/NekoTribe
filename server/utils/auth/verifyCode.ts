/**
 * 基于 Redis 的一次性验证码校验工具。
 * 从 `verification_code:<account>` 读取已签发验证码并严格区分过期/缺失（400）与输入错误（401），
 * 校验通过后立即删除键以防验证码被重复使用。
 */
import Redis from 'ioredis';

/**
 * 校验验证码工具函数
 * @param account 邮箱或手机号
 * @param code 用户输入的验证码
 * @returns 校验通过返回 true，否则抛出错误
 */
export async function verifyCode(
  account: string,
  code: string,
  redis: Redis
): Promise<boolean> {
  const storedCode: string | null = await redis.get(
    `verification_code:${account}`
  );
  // 键不存在说明未发送、已过期或已被消费，返回 400 提示重新获取
  if (!storedCode) {
    throw createError({
      statusCode: 400,
      message: '验证码不存在或已过期',
      statusMessage: '验证码不存在或已过期',
      data: {
        success: false,
        message: '验证码不存在或已过期',
        code: 400,
        timestamp: new Date().toISOString()
      } as ErrorResponse
    });
  }
  // 验证码存在但不匹配时保留原键（允许在有效期内重试），返回 401
  if (code !== storedCode) {
    throw createError({
      statusCode: 401,
      message: '验证码错误',
      statusMessage: '验证码错误',
      data: {
        success: false,
        message: '验证码错误',
        code: 401,
        timestamp: new Date().toISOString()
      } as ErrorResponse
    });
  }
  // 校验通过后立即消费并删除 Redis 键，防止同一验证码被重放
  await redis.del(`verification_code:${account}`);
  return true;
}
