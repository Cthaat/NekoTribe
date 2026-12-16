// 前后端共享的账号注册与变更输入基础校验工具：
// 与现有 Nuxt 注册表单保持一致的邮箱格式和名称最小长度约束，避免客户端与服务端规则漂移。
import { z } from 'zod/v3';

// Keep new identifiers aligned with the existing Nuxt registration forms.
const email = z.string().email();
// 校验新注册或换绑的邮箱地址是否符合 Zod 邮箱格式规范。
export function validNewEmail(value: string): boolean {
  return email.safeParse(value).success;
}

// 校验注册用户名/显示名称满足最少 2 个字符的长度下限。
export function validRegistrationName(value: string): boolean {
  return value.length >= 2;
}
