/**
 * API v2 认证令牌响应构造工具。
 * 负责将登录、注册、刷新令牌流程产生的内部驼峰对象与 `Date` 过期时间统一序列化为对外契约 `V2TokenData`（snake_case + ISO-8601）。
 */

/** 构造 v2 令牌响应载荷所需的会话与双令牌信息 */
interface BuildV2TokenDataInput {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
}

/** 将内部令牌结果格式化为统一的 v2 响应数据结构，过期时间统一转为 UTC ISO-8601 字符串 */
export function buildV2TokenData(
  input: BuildV2TokenDataInput
): V2TokenData {
  return {
    session_id: input.sessionId,
    access_token: input.accessToken,
    refresh_token: input.refreshToken,
    access_token_expires_at: input.accessExpiresAt.toISOString(),
    refresh_token_expires_at: input.refreshExpiresAt.toISOString()
  };
}
