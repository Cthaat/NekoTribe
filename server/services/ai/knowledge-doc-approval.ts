// 群组知识文档能力门控与生成审批绑定校验模块。
// 控制 B2.3 群文档特性的请求头/环境变量双重开关、校验活跃访问令牌与群成员资格，
// 并读取和二次核验群知识问答审批文件及受绑定的模型配置快照。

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

// 审批标识字段格式与群知识问答允许的数据类别白名单。
const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const scopes = ['group-post', 'group-comment', 'group-knowledge-document'];

/** 判断当前请求是否同时满足服务端草稿开关、历史兼容声明与客户端能力请求头，以决定是否暴露群知识文档。 */
export function canReadKnowledgeDocuments(event: H3Event): boolean {
  return groupDocsDraftEnabled() &&
    process.env.AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE === documentCapability &&
    getHeader(event, documentCapabilityHeader) === documentCapability;
}

/** 校验当前访问令牌在数据库中仍处于活跃会话，且用户具备目标群组的知识库成员资格。 */
export async function requireCurrentKnowledgeActor(event: H3Event, connection: Connection, group: number) {
  const { userId, sessionId, jti, type } = v2Auth(event);
  if (type !== 'access' || !sessionId || !jti ||
      !await readActiveSession(connection, { userId, sessionId, jti })) v2Unauthorized();
  await requireKnowledgeMembership(connection, userId, group);
}

/**
 * 读取并校验群知识问答审批文档，核实目标 `group` 在授权群组列表内并解析绑定的文本模型配置。
 * 绑定加载完成后立即重读审批文档比对摘要，防止审批文件并发漂移。
 */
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
