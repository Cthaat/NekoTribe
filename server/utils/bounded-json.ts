/**
 * 带字节上限的 JSON 对象请求体解析工具。
 * 供 v2 写接口使用，在解析 JSON 前对原始请求流执行硬字节限制，
 * 超限、JSON 语法非法或顶层值不是普通对象时统一抛出带指定文案的 400 错误。
 */
import type { H3Event } from 'h3';
import { v2BadRequest } from './v2';

/**
 * 读取并解析 H3 请求体为顶层 JSON 对象（拒绝数组、`null` 与基础类型）。
 * @param maxBytes 允许接收的最大原始字节数
 * @param invalid 超限或解析/校验失败时抛给客户端的 400 提示文案
 */
export async function readBoundedJsonObject(event: H3Event, maxBytes: number, invalid: string): Promise<Record<string, unknown>> {
  const pieces: Buffer[] = [];
  let bytes = 0;
  // 退出迭代时不销毁底层请求 socket，确保超限抛出 400 响应能够正常发回客户端
  for await (const chunk of event.node.req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) v2BadRequest(invalid);
    pieces.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(pieces, bytes).toString('utf8')); }
  catch { return v2BadRequest(invalid); }
  // 仅接受非数组 JSON 对象作为请求体
  if (!value || typeof value !== 'object' || Array.isArray(value)) return v2BadRequest(invalid);
  return value as Record<string, unknown>;
}
