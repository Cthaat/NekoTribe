/**
 * 异地登录（登录地域变更）判定工具。
 * 基于部署级静态快照 `NEKO_LOGIN_REGION_MAP`（规范化 IP -> 地域 ID 的 JSON 对象），
 * 比较上次登录 IP 与本次登录 IP 是否映射到不同的非空地域，供安全风控/登录提醒触发使用。
 */
import { canonicalIp } from './client-ip';

// All backends must use the same deployment-local snapshot of canonical IPs to region IDs.
/**
 * 判断两次登录 IP 是否发生了地域变化。
 * 当映射表未配置/JSON 损坏、任一 IP 无法规范化、两 IP 相同或任一 IP 缺失有效地域映射时，保守返回 `false` 避免误报。
 */
export function changedLoginRegion(previousIp: string, currentIp: string): boolean {
  const source = process.env.NEKO_LOGIN_REGION_MAP;
  if (!source) return false;
  const previous = canonicalIp(previousIp);
  const current = canonicalIp(currentIp);
  // 无法识别 IP 或两次规范化 IP 完全一致时无需查表，直接判定未变更
  if (previous === 'unknown' || current === 'unknown' || previous === current) return false;
  try {
    const regions: unknown = JSON.parse(source);
    if (!regions || typeof regions !== 'object' || Array.isArray(regions)) return false;
    const byIp = regions as Record<string, unknown>;
    const a = byIp[previous], b = byIp[current];
    // 仅当新旧 IP 均命中非空地域字符串且去空白后不相等时，才认定为异地登录
    return typeof a === 'string' && typeof b === 'string' &&
      a.trim() !== '' && b.trim() !== '' && a.trim() !== b.trim();
  } catch {
    return false;
  }
}
