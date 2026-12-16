/**
 * 刷新令牌（`refresh_token`）请求提取工具。
 * 按 HttpOnly Cookie 优先、请求体次之（支持表单与 JSON）的顺序读取凭证，
 * 并通过 1 MiB 字节上限、媒体类型过滤及严格 UTF-8 解码防范超大包与请求走私/CSRF 风险。
 */
import { getCookie, getHeader, type H3Event } from 'h3';

/** 刷新凭证请求体允许的最大字节数（1 MiB） */
const maxBodyBytes = 1024 * 1024;

/**
 * 在字节上限内安全读取请求体文本，兼容 Web Request Stream 与 Node 原生请求流。
 * 超出上限或流形态异常时立即中断并返回 `null`；最后以 `fatal: true` 执行严格 UTF-8 解码。
 */
async function readCredentialBody(event: H3Event): Promise<string | null> {
  // 若请求头声明的长度已超限则直接拒绝，避免进入流读取
  const length = getHeader(event, 'content-length');
  if (length && Number(length) > maxBodyBytes) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  // 增量累计分块字节数，超限时返回 false 触发早停
  const append = (chunk: Uint8Array) => {
    if (chunk.byteLength > maxBodyBytes - size) return false;
    size += chunk.byteLength;
    chunks.push(chunk);
    return true;
  };

  // 优先走 Web Fetch API 风格请求体（如测试环境或已缓冲的 _requestBody），否则读取 Node 原始流
  const webBody = event.web?.request?.body ?? event._requestBody;
  if (webBody != null) {
    const reader = new Response(webBody).body?.getReader();
    if (!reader) return null;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!append(chunk.value)) {
          // 超限时主动取消流并吞掉取消异常，随后在 finally 中释放 reader 锁
          void reader.cancel().catch(() => {});
          return null;
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    // 禁用退出迭代时销毁底层 socket，保证响应仍可正常写回
    for await (const chunk of event.node.req.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk) || !append(chunk)) return null;
    }
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
}

/**
 * 从 `application/x-www-form-urlencoded` 正文中提取唯一的 `refresh_token`。
 * 拒绝包含 `;` 分隔符或重复出现 `refresh_token` 键的表单，防止参数污染导致多后端解析不一致。
 */
function formCredential(text: string): string | null {
  if (text.includes(';')) return null;
  const decode = (value: string) => decodeURIComponent(value.replaceAll('+', ' '));
  let token: string | null = null;
  for (const entry of text.split('&')) {
    const split = entry.indexOf('=');
    const key = decode(split < 0 ? entry : entry.slice(0, split));
    const value = decode(split < 0 ? '' : entry.slice(split + 1));
    if (key === 'refresh_token') {
      // 检测到重复字段直接判非法，避免“首值/末值优先”歧义
      if (token !== null) return null;
      token = value;
    }
  }
  return token;
}

/**
 * 从 H3 请求中提取 `refresh_token` 凭证：
 * 1. 优先使用 `refresh_token` Cookie；
 * 2. 回退解析请求体，但显式拒绝 `text/*` 类型以阻断浏览器 CORS 简单请求绕过预检；
 * 3. 根据 `Content-Type` 分别按表单或严格 JSON 自身属性提取非空字符串凭证。
 */
export async function readRefreshCredential(event: H3Event): Promise<string | null> {
  const cookie = getCookie(event, 'refresh_token');
  if (cookie) return cookie.trim() || null;
  const mediaType = getHeader(event, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  // 拒绝 text/plain 等简单请求媒体类型，避免绕过浏览器跨域预检
  if (mediaType?.startsWith('text/')) return null;
  try {
    const text = await readCredentialBody(event);
    if (!text) return null;
    if (mediaType === 'application/x-www-form-urlencoded') return formCredential(text)?.trim() || null;
    const body: unknown = JSON.parse(text);
    // 仅接受非数组对象且必须拥有自身属性 `refresh_token`（防御原型链属性）
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'refresh_token')) return null;
    const token = (body as Record<string, unknown>).refresh_token;
    return typeof token === 'string' ? token.trim() || null : null;
  } catch {
    return null;
  }
}
