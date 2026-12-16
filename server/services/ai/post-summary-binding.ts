/**
 * 帖子摘要模型审批绑定服务：读取并严格校验审批文件，结合底层文本模型绑定生成可复核的审批快照。
 * 核心不变量：审批文件须为受限大小的合法 UTF-8 JSON 对象，且在异步加载模型配置前后摘要必须一致（防 TOCTOU）。
 */
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';
import { approvedTextBinding } from './translation-binding';
import { postSummaryScopes, type PostSummaryScope } from './post-summary-evidence';

/** 审批标识与代次标签的合法字符集（1~64 位字母数字及 `._-`）。 */
const approvalLabel = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * 以有界字节数（最大 4096 字节）安全读取并解析阅读类审批 JSON 文件。
 * 返回原始 JSON 对象及文件原始字节的 SHA-256 摘要；任何超限、非普通文件、字段数不符或重复键均抛 503。
 */
export async function readReadingApprovalDocument(path: string | undefined, fields: number) {
  if (!path) v2ServiceUnavailable();
  const file = await open(path, 'r');
  // 分配 4097 字节缓冲区：若读满说明文件超过 4096 字节上限，立即拒绝。
  const buffer = Buffer.alloc(4097);
  let offset = 0;
  try {
    if (!(await file.stat()).isFile()) v2ServiceUnavailable();
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  if (offset === buffer.length) v2ServiceUnavailable();
  const bytes = buffer.subarray(0, offset);
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const record: unknown = JSON.parse(raw);
  if (!record || typeof record !== 'object' || Array.isArray(record)) v2ServiceUnavailable();
  // 同时验证解析后键数量与原始文本成员数量，防御重复键覆盖和多余成员注入。
  if (Object.keys(record).length !== fields || hasTooManyAiBodyMembers(raw, fields)) v2ServiceUnavailable();
  return { record: record as Record<string, unknown>, digest: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * 解析帖子摘要专用审批文件并验证目标可见性 `scope` 是否在批准范围内。
 * 约束字段集合固定为 6 个，且 `scopes` 不得含重复项或未知可见性值。
 */
async function readApproval(scope: PostSummaryScope) {
  const { record, digest } = await readReadingApprovalDocument(process.env.NEKO_NUXT_B23_POST_SUMMARY_APPROVAL_FILE, 6);
  const { bindingId, approvalGeneration, purpose, scopes, profile, configSha256 } = record;
  if (typeof bindingId !== 'string' || !approvalLabel.test(bindingId) ||
      typeof approvalGeneration !== 'string' || !approvalLabel.test(approvalGeneration) || purpose !== 'post_summary' ||
      !Array.isArray(scopes) || !scopes.includes(scope) || new Set(scopes).size !== scopes.length ||
      !scopes.every(value => postSummaryScopes.some(candidate => candidate === value)) ||
      typeof profile !== 'string' || typeof configSha256 !== 'string') v2ServiceUnavailable();
  return { profile, configSha256, digest };
}

/**
 * 解析并校验指定可见性范围的帖子摘要模型绑定。
 * 在异步读取模型配置后再次重读审批文件比对摘要，保证审批与模型配置的一致性；任何异常统一收敛为 503。
 */
export async function approvedPostSummaryBinding(scope: PostSummaryScope) {
  try {
    const approval = await readApproval(scope);
    const binding = await approvedTextBinding(approval.profile, approval.configSha256);
    // Loading the model configuration may wait on I/O. Reobserve approval after it.
    if ((await readApproval(scope)).digest !== approval.digest) v2ServiceUnavailable();
    return { ...binding, approvalDigest: approval.digest };
  } catch {
    v2ServiceUnavailable();
  }
}
