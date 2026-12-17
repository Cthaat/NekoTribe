/**
 * 群组知识文档与受审批群组检索的共享契约常量与纯函数实现。
 * 供知识库索引服务与 Nuxt 业务层共用，保证能力头标识、文档 ID 范围、内容可读性门槛及版本哈希完全一致。
 */
import { createHash } from 'node:crypto';

// 扩展能力标识、HTTP 能力协商头、源类型及安全整数 ID 上限
export const approvedGroupCapability = 'group-knowledge-approved-v1';
export const documentCapability = 'group-knowledge-doc-v1';
export const documentCapabilityHeader = 'x-neko-knowledge-capability';
export const documentKind = 'group_knowledge_doc';
export const maxDocumentId = 999999999999999;

/** 判断值是否为正安全整数且不超过 maxDocumentId。 */
export function documentId(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= maxDocumentId;
}

/** 对固定协议前缀及文档各字段写入 4 字节大端长度前缀后计算 SHA-256，防止字段拼接边界歧义引发哈希碰撞。 */
export function documentVersion(group, id, revision, title, content) {
  const hash = createHash('sha256');
  for (const field of ['neko-group-knowledge-doc-v1', String(group), String(id), String(revision), title, content]) {
    const bytes = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex');
}

/** 校验文档标题（<=256 字节）与正文（<=65536 字节）均为合法 UTF-16 且包含至少一个非 Unicode 空白字符。 */
export function readableDocument(title, content) {
  return [[title, 256], [content, 65536]].every(([value, max]) =>
    typeof value === 'string' && value.isWellFormed() && /[^\p{White_Space}]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= max);
}
