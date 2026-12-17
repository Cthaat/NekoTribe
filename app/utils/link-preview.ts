/**
 * 链接预览 URL 合法性校验与首链接提取工具。
 * 职责：依据跨端共享规范 `specifications/requirements/link-preview.json` 的字节上限，
 * 对候选 URL 执行协议/authority/端口/凭据/控制字符过滤，并从正文文本中提取首个可预览外链。
 */
import policy from '../../specifications/requirements/link-preview.json' with { type: 'json' };

/**
 * 校验并规范化单条用于抓取卡片预览的 HTTP/HTTPS URL。
 * 约束：禁止 userinfo、百分号混淆 authority、显式端口、控制字符与反斜杠；
 * 剥离 hash 后检查 UTF-8 字节长度不超过 `policy.max_url_bytes`，否则返回 `null`。
 */
export function previewUrl(raw: string): string | null {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  // 预检原始 authority 与控制字符，拦截 URL 解析器自动容错可能放行的畸形写法
  // eslint-disable-next-line no-control-regex
  if (!authority || /[@%]/.test(authority) || authority.endsWith(':') || /[\u0000-\u0020\u007f\\]/u.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  // 拒绝缺主机名、携带凭据或指定非默认端口的链接，降低服务端抓取风险
  if (!url.hostname || url.username || url.password || url.port) return null;
  url.hash = '';
  return new TextEncoder().encode(url.href).length <= policy.max_url_bytes ? url.href : null;
}

/**
 * 扫描正文文本，剥离匹配项尾部紧随的中英文句末标点与闭括号后，
 * 返回首个通过 `previewUrl` 安全校验的规范化链接；无有效链接时返回 `null`。
 */
export function firstPreviewUrl(source: string): string | null {
  for (const [match] of source.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
    const url = previewUrl(match.replace(/[.,!?;:，。！？；：、）】》]+$/u, ''));
    if (url) return url;
  }
  return null;
}
