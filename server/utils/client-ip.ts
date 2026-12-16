/**
 * 客户端 IP 地址提取与规范化工具。
 * 供请求日志（`logging.ts`）、登录地域检测（`login-region.ts`）与限流策略共用：
 * 统一将 IPv6 压缩格式标准化并把 IPv4-mapped IPv6 还原为点分十进制 IPv4，且仅在显式开启 `TRUST_PROXY` 时采信代理头。
 */
import type { H3Event } from 'h3';

import { isIP } from 'node:net';

/**
 * 将原始 IP 字符串规范化为标准表示；非法地址或包含 `%` 作用域区标识（zone ID）的地址统一返回 `'unknown'`。
 * 对于 `::ffff:a.b.c.d`（经 URL 解析后会呈 `::ffff:xxxx:yyyy`）的 IPv4 映射地址，还原为标准 IPv4 字符串，
 * 确保双栈环境下同一客户端在不同后端间生成一致的 IP 键。
 */
export function canonicalIp(address: string | undefined): string {
  // 拒绝带接口区标识（如 fe80::1%eth0）的链路本地地址，避免键分裂
  if (!address || address.includes('%')) return 'unknown';
  switch (isIP(address)) {
    case 4: return address;
    case 6: {
      // 借助 WHATWG URL 解析器执行 RFC 5952 规范化压缩
      const host = new URL(`http://[${address}]`).hostname.slice(1, -1);
      // 识别并拆解 IPv4-mapped IPv6 地址的两个 16 位十六进制段，还原为 4 段十进制 IPv4
      const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(host);
      if (!mapped) return host;
      const high = parseInt(mapped[1]!, 16), low = parseInt(mapped[2]!, 16);
      return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
    }
    default: return 'unknown';
  }
}

/** 判断部署环境是否显式信任反向代理传递的转发头（`TRUST_PROXY` 为 1/true/yes/on） */
function trustProxyHeaders(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    String(process.env.TRUST_PROXY ?? '')
      .trim()
      .toLowerCase()
  );
}

/**
 * 提取当前请求的规范化客户端 IP：
 * 开启代理信任时优先取 `X-Forwarded-For` 首个合法 IP，否则（或代理头无效时）安全回退到直连 socket 的 `remoteAddress`。
 */
export function getClientIp(event: H3Event): string {
  if (trustProxyHeaders()) {
    const forwardedFor =
      event.node.req.headers['x-forwarded-for'];
    const forwardedIp = Array.isArray(forwardedFor)
      ? forwardedFor[0]
      : forwardedFor;
    const ip = forwardedIp
      ?.toString()
      .split(',')[0]
      ?.trim();

    const canonical = canonicalIp(ip);
    if (canonical !== 'unknown') {
      return canonical;
    }
  }

  return canonicalIp(event.node.req.socket.remoteAddress);
}
