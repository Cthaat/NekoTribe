import { getHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import { isAbsolute } from 'node:path';
import { readActiveSession } from '~/server/utils/auth-session';
import { v2Auth, v2Unauthorized } from '~/server/utils/v2';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { groupDocsDraftEnabled } from '~/server/utils/translation-draft';
import { documentCapability, documentCapabilityHeader, documentId } from '../../../scripts/knowledge-index/group-doc-contract.mjs';
import { readReadingApprovalDocument } from './post-summary-binding';
import { approvedTextBinding } from './translation-binding';
import { requireKnowledgeMembership } from './knowledge-scope';

const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const scopes = ['group-post', 'group-comment', 'group-knowledge-document'];

export function canReadKnowledgeDocuments(event: H3Event): boolean {
  return groupDocsDraftEnabled() &&
    process.env.AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE === documentCapability &&
    getHeader(event, documentCapabilityHeader) === documentCapability;
}

export async function requireCurrentKnowledgeActor(event: H3Event, connection: Connection, group: number) {
  const { userId, sessionId, jti, type } = v2Auth(event);
  if (type !== 'access' || !sessionId || !jti ||
      !await readActiveSession(connection, { userId, sessionId, jti })) v2Unauthorized();
  await requireKnowledgeMembership(connection, userId, group);
}

export async function approvedGroupKnowledgeBinding(group: number) {
  const path = process.env.AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE;
  if (!path || !isAbsolute(path)) v2ServiceUnavailable();
  try {
    const { record, digest } = await readReadingApprovalDocument(path, 7);
    const { bindingId, approvalGeneration, purpose, dataCategories, groupIds, profile, configSha256 } = record;
    if (typeof bindingId !== 'string' || !label.test(bindingId) ||
        typeof approvalGeneration !== 'string' || !label.test(approvalGeneration) || purpose !== 'knowledge_answer' ||
        !Array.isArray(dataCategories) || !dataCategories.length || new Set(dataCategories).size !== dataCategories.length ||
        !dataCategories.every(category => scopes.includes(category)) ||
        !Array.isArray(groupIds) || !groupIds.length || groupIds.length > 128 ||
        !groupIds.every(documentId) || new Set(groupIds).size !== groupIds.length || !groupIds.includes(group) ||
        typeof profile !== 'string' || typeof configSha256 !== 'string') v2ServiceUnavailable();
    const bound = await approvedTextBinding(profile, configSha256);
    if ((await readReadingApprovalDocument(path, 7)).digest !== digest) v2ServiceUnavailable();
    return { ...bound, approvalDigest:digest, categories: new Set<string>(dataCategories) };
  } catch {
    v2ServiceUnavailable();
  }
}
