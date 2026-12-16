// 路由路径正整数 ID 严格解析工具：
// 拒绝前导零、正负号、浮点与超安全整数范围的标识，保证 Nuxt、Rust、Go 多后端及 Oracle 间 ID 语义完全一致。
import { getRouterParam } from 'h3';
import type { H3Event } from 'h3';
import { v2BadRequest } from './v2';

/** Require a canonical positive integer that JavaScript and the other backends represent exactly. */
/**
 * 读取并校验路由参数中的规范正整数 ID（无前导零且在 JS 安全整数范围内），不合法时抛出 400。
 */
export function v2SafeRouterId(event: H3Event, key: string): number {
  const raw = getRouterParam(event, key, { decode: true }) ?? '';
  const id = Number(raw);
  // 仅允许不带前导零的十进制正整数，且必须满足 Number.isSafeInteger 防止大数精度丢失
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest(`${key} 参数错误`);
  return id;
}
