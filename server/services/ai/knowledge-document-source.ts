import type { H3Event } from 'h3';
import oracledb from 'oracledb';
import { lexicalStatement } from '../../../scripts/knowledge-index/document-lexical.mjs';
import { v2Auth } from '~/server/utils/v2';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { requireGroupKnowledgeDocsSchema } from '~/server/database/readiness';
import { documentId, documentKind, documentVersion, readableDocument } from '../../../scripts/knowledge-index/group-doc-contract.mjs';
import type { IndexedSource, KnowledgeSource } from './knowledge-source';

const base = `SELECT d.doc_id, d.group_id, d.revision, d.title, d.content
  FROM n_group_knowledge_docs d
  JOIN n_groups g ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0
  JOIN n_group_members m ON m.group_id=d.group_id AND m.user_id=:viewer AND m.status='active'
  JOIN n_users u ON u.user_id=m.user_id AND u.is_active=1 AND u.status='active'
  WHERE d.group_id=:group_id AND DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536`;
interface DocumentRow {
  DOC_ID: number;
  GROUP_ID: number;
  REVISION: number;
  TITLE: string;
  CONTENT: string;
}
const opts: oracledb.ExecuteOptions = { outFormat: oracledb.OUT_FORMAT_OBJECT,
  fetchTypeHandler: metadata => metadata.name === 'CONTENT' ? { type: oracledb.STRING } : undefined };

function source(row: DocumentRow, group: number): KnowledgeSource {
  const { DOC_ID: id, GROUP_ID: groupId, REVISION: revision, TITLE: title, CONTENT: content } = row;
  if (groupId !== group || !documentId(id) || !documentId(revision) || !readableDocument(title, content)) {
    v2ServiceUnavailable();
  }
  return { kind: documentKind, id, group_id: groupId, revision,
    version: documentVersion(groupId, id, revision, title, content), content: title + '\n' + content };
}

export async function discoverKnowledgeDocuments(event: H3Event, connection: oracledb.Connection,
  group: number, term: string, limit: number): Promise<KnowledgeSource[]> {
  const plan = lexicalStatement(base, term, limit);
  if (!plan) return [];
  await requireGroupKnowledgeDocsSchema(connection);
  const { rows } = await connection.execute<DocumentRow>(plan.sql,
    { viewer: v2Auth(event).userId, group_id: group, ...plan.binds }, opts);
  if (!rows || rows.length > limit) v2ServiceUnavailable();
  return rows.map(row => source(row, group));
}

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
