// 群组知识文档数据源模块。
// 面向 Oracle `n_group_knowledge_docs` 表提供带实时成员/活跃用户联表权限约束的词法发现与精确水合，
// 确保所有返回的群文档均计算确定性内容版本哈希以支持引用新鲜度核验。

import type { H3Event } from 'h3';
import oracledb from 'oracledb';
import { v2Auth } from '~/server/utils/v2';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { requireGroupKnowledgeDocsSchema } from '~/server/database/readiness';
import { documentId, documentKind, documentVersion, readableDocument } from '../../../scripts/knowledge-index/group-doc-contract.mjs';
import type { IndexedSource, KnowledgeSource } from './knowledge-source';

// 基础安全查询：在 SQL 层面强制要求目标群组有效、当前用户为活跃群成员且正文长度在 1..65536 字节内。
const base = `SELECT d.doc_id, d.group_id, d.revision, d.title, d.content
  FROM n_group_knowledge_docs d
  JOIN n_groups g ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0
  JOIN n_group_members m ON m.group_id=d.group_id AND m.user_id=:viewer AND m.status='active'
  JOIN n_users u ON u.user_id=m.user_id AND u.is_active=1 AND u.status='active'
  WHERE d.group_id=:group_id AND DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536`;

/** Oracle 群知识文档查询行结构。 */
interface DocumentRow {
  DOC_ID: number;
  GROUP_ID: number;
  REVISION: number;
  TITLE: string;
  CONTENT: string;
}

// 强制将 CLOB 列 `CONTENT` 直接以字符串形式读取，避免返回流式 LOB 句柄。
const opts: oracledb.ExecuteOptions = { outFormat: oracledb.OUT_FORMAT_OBJECT,
  fetchTypeHandler: metadata => metadata.name === 'CONTENT' ? { type: oracledb.STRING } : undefined };

/** 校验文档行完整性并构建带 `documentVersion` 哈希的标准化 `KnowledgeSource`。 */
function source(row: DocumentRow, group: number): KnowledgeSource {
  const { DOC_ID: id, GROUP_ID: groupId, REVISION: revision, TITLE: title, CONTENT: content } = row;
  if (groupId !== group || !documentId(id) || !documentId(revision) || !readableDocument(title, content)) {
    v2ServiceUnavailable();
  }
  return { kind: documentKind, id, group_id: groupId, revision,
    version: documentVersion(groupId, id, revision, title, content), content: title + '\n' + content };
}

/** 按关键词在目标群组知识文档的标题与正文中执行子串词法检索，按文档 ID 倒序返回最多 `limit` 条。 */
export async function discoverKnowledgeDocuments(event: H3Event, connection: oracledb.Connection,
  group: number, term: string, limit: number): Promise<KnowledgeSource[]> {
  await requireGroupKnowledgeDocsSchema(connection);
  const { rows } = await connection.execute<DocumentRow>(base +
    ' AND (INSTR(d.title,:term)>0 OR DBMS_LOB.INSTR(d.content,:term)>0) ORDER BY d.doc_id DESC FETCH FIRST :limit ROWS ONLY',
  { viewer: v2Auth(event).userId, group_id: group, term, limit }, opts);
  if (!rows || rows.length > limit) v2ServiceUnavailable();
  return rows.map(row => source(row, group));
}

/**
 * 依据候选引用的 `(group_id, doc_id, revision)` 精确定位群知识文档并复核内容版本哈希。
 * 文档已删除、无权限访问、修订号变更或内容哈希不匹配时返回 `null`。
 */
export async function hydrateKnowledgeDocument(event: H3Event, connection: oracledb.Connection,
  group: number, candidate: IndexedSource): Promise<KnowledgeSource | null> {
  if (candidate.kind !== documentKind || candidate.group_id !== group) return null;
  const { rows } = await connection.execute<DocumentRow>(base + ' AND d.doc_id=:doc_id AND d.revision=:revision',
    { viewer: v2Auth(event).userId, group_id: group, doc_id: candidate.id, revision: candidate.revision }, opts);
  if (!rows || rows.length > 1) v2ServiceUnavailable();
  if (!rows[0]) return null;
  const current = source(rows[0], group);
  return current.version === candidate.version ? current : null;
}
