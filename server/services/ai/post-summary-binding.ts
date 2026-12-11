import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';
import { approvedTextBinding } from './translation-binding';
import { postSummaryScopes, type PostSummaryScope } from './post-summary-evidence';

const approvalLabel = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export async function readReadingApprovalDocument(path: string | undefined, fields: number) {
  if (!path) v2ServiceUnavailable();
  const file = await open(path, 'r');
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
  if (Object.keys(record).length !== fields || hasTooManyAiBodyMembers(raw, fields)) v2ServiceUnavailable();
  return { record: record as Record<string, unknown>, digest: createHash('sha256').update(bytes).digest('hex') };
}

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
