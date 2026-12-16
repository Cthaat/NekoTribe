/**
 * AI 助手回复元数据的前端格式校验工具。
 * 约束模型版本标识与配置修订号仅在 `role === 'assistant'` 时有效，防止异常数据或非助手角色消息污染界面展示。
 */

/** 允许的模型版本标识正则：须以 ASCII 字母或数字开头，总长度 1~128，仅含字母、数字及 `.` `_` `+` `-`。 */
const modelVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

/**
 * 校验并提取 AI 助手消息的模型版本字符串。
 * 仅当角色为 `assistant`、值为无首尾空白的合法版本标识时原样返回，否则返回 null。
 */
export function aiModelVersion(role: unknown, value: unknown): string | null {
  return role === 'assistant' && typeof value === 'string' &&
    value.trim() === value && modelVersionPattern.test(value) ? value : null;
}

/**
 * 类型守卫：判断给定值是否为 AI 助手消息携带的合法配置修订号（1 ~ 999,999,999,999,999 的安全正整数）。
 */
export function isAiReplyConfigRevision(role: unknown, value: unknown): value is number {
  return role === 'assistant' && typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 1 && value <= 999_999_999_999_999;
}
