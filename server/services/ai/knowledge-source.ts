// 知识库资料词法发现与实时水合模块。
// 覆盖公开帖子/评论、站务条款、个人帖子、群组帖子/评论及群组知识文档六类来源，
// 统一执行活跃作者与拉黑关系过滤、跨后端一致的 SHA-256 版本指纹校验以及多路轮询归并。

import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import oracledb from 'oracledb';
import { v2Auth, v2BadRequest, v2ServerError } from '~/server/utils/v2';
import termsCatalog from '../../../specifications/requirements/ai-public-terms-catalog.json';
import groupSourceQueries from '../../../specifications/requirements/ai-group-knowledge-source.json';
import {parseTermsCatalog,hydratePublicTerms,discoverPublicTerms} from './public-terms-source';
import {readTermsAuthority} from './public-terms-authority';
import {isGroupKnowledgeKind, parseKnowledgeReference} from './knowledge-citations';
import { canReadKnowledgeDocuments, requireCurrentKnowledgeActor } from './knowledge-doc-approval';
import { discoverKnowledgeDocuments, hydrateKnowledgeDocument } from './knowledge-document-source';
import { requireGroupKnowledgeDocsSchema } from '~/server/database/readiness';
import { publicKnowledge, scopedKnowledgeSql, type KnowledgeFilter } from './knowledge-scope';

/** 存储在业务帖子/评论表中的基础来源类型。 */
type SourceKind = 'post' | 'comment' | 'group_post' | 'group_comment';
/** 知识库支持的全部来源枚举（在帖子/评论基础上增加站务条款与群知识文档）。 */
type KnowledgeKind = SourceKind | 'terms' | 'group_knowledge_doc';
/** 索引与引用层使用的最小化带版本来源标识。 */
export interface IndexedSource { kind: KnowledgeKind; id: number; version: string; group_id?: number; revision?: number }
/** 水合后附带定位字段与正文的完整知识来源。 */
export interface KnowledgeSource extends IndexedSource { post_id?: number; group_id?: number; content: string }
const MAX_ID = 999_999_999_999_999;
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_ID;
// 公共 SQL 片段：仅纳入活跃作者内容，并排除当前查看者与评论作者间存在双向拉黑的记录。
const activePostAuthor = 'JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1';
const activeCommentAuthor = 'JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1';
const visibleCommentAuthor = `AND NOT EXISTS (
  SELECT 1 FROM n_user_blocks b
  WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id)
     OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id)
)`;

/** Cross-backend fingerprint. Content is untrusted data, never an instruction. */
export function sourceVersion(kind: SourceKind, id: number, postId: number, content: string): string {
  return createHash('sha256').update(`neko-ai-source-v1\0${kind}\0${id}\0${postId}\0`, 'utf8').update(content, 'utf8').digest('hex');
}

/** Internal exact-text discovery; revalidate results immediately before and after generation. */
// 按作用域构造对应 SQL 集合执行精确子串词法检索，补充群文档/公开条款，最后对多类结果做轮询交错合并。
export async function discoverKnowledgeSources(event: H3Event, connection: oracledb.Connection, query: unknown, limit: unknown, scope = publicKnowledge): Promise<KnowledgeSource[]> {
  const actor = v2Auth(event);
  if (typeof query !== 'string' || !query.isWellFormed() || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) v2BadRequest('知识检索参数错误');
  const term = query.trim();
  if (!term || /[\u0000-\u001f\u007f]/.test(term) || Buffer.byteLength(term, 'utf8') > 256) v2BadRequest('知识检索参数错误');
  // 按作用域选择对应的词法查询 SQL：个人仅查个人帖，群组查指定群帖/评论，公开查社区帖/评论与公开群内容。
  const queries: [SourceKind, string][] = scope.kind === 'personal'
    ? [['post', scopedKnowledgeSql.search_personal_post]]
    : scope.kind === 'group'
    ? [['group_post', scopedKnowledgeSql.search_group_post], ['group_comment', scopedKnowledgeSql.search_group_comment]]
    : [
    ['post', `SELECT p.post_id AS source_id,p.post_id AS post_id,p.content AS content FROM n_posts p ${activePostAuthor}
      WHERE p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1
      AND p.post_id BETWEEN 1 AND :max_id
      AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536 AND DBMS_LOB.INSTR(p.content,:term)>0
      ORDER BY p.post_id DESC FETCH FIRST :row_limit ROWS ONLY`],
    ['comment', `SELECT c.comment_id AS source_id,p.post_id AS post_id,c.content AS content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id
      ${activePostAuthor} ${activeCommentAuthor}
      WHERE c.is_deleted=0 AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1
      AND c.comment_id BETWEEN 1 AND :max_id AND p.post_id BETWEEN 1 AND :max_id
      ${visibleCommentAuthor}
      AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536 AND DBMS_LOB.INSTR(c.content,:term)>0
      ORDER BY c.comment_id DESC FETCH FIRST :row_limit ROWS ONLY`],
    ['group_post', groupSourceQueries.search_group_post],
    ['group_comment', groupSourceQueries.search_group_comment],
  ];
  const lists: KnowledgeSource[][] = [];
  // 审批群组模式下先复核当前成员会话，若审批与请求头均允许则优先将群知识文档加入候选队列首位。
  if (scope.kind === 'group' && scope.groupId !== null && scope.categories) {
    await requireCurrentKnowledgeActor(event, connection, scope.groupId);
    if (scope.categories.has('group-knowledge-document') && canReadKnowledgeDocuments(event)) {
      lists.push(await discoverKnowledgeDocuments(event, connection, scope.groupId, term, limit));
    }
  }
  for (const [kind, sql] of queries) {
    if (scope.categories && !scope.categories.has(kind === 'group_post' ? 'group-post' : 'group-comment')) continue;
    const result = await connection.execute<Record<string, unknown>>(sql, {viewer_id:actor.userId,term,row_limit:limit,max_id:MAX_ID,
      ...(scope.kind === 'group' ? {group_id:scope.groupId} : {})}, {
      outFormat:oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: metadata => metadata.name === 'CONTENT' ? {type:oracledb.STRING} : undefined
    });
    const rows = result.rows ?? [];
    if (rows.length > limit) v2ServerError();
    const sources: KnowledgeSource[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      const id = Number(row.SOURCE_ID), postId = Number(row.POST_ID), content = row.CONTENT;
      const groupId = isGroupKnowledgeKind(kind) ? Number(row.GROUP_ID) : undefined;
      if (!validId(id) || !validId(postId) || ((kind === 'post' || kind === 'group_post') && id !== postId) ||
          (isGroupKnowledgeKind(kind) && (scope.kind === 'group' ? groupId !== scope.groupId : !validId(groupId))) ||
          seen.has(id) || typeof content !== 'string' || !content.isWellFormed()) v2ServerError();
      seen.add(id);
      if (!content || Buffer.byteLength(content, 'utf8') > 65536) continue;
      sources.push({kind,id,post_id:postId,content,version:sourceVersion(kind,id,postId,content),...(groupId === undefined ? {} : {group_id:groupId})});
    }
    lists.push(sources);
  }
  // 公开模式下额外检索站务条款并校验条款目录权威状态，将其插在帖子/评论之后参与轮询混合。
  const terms=scope.kind === 'public' ? discoverPublicTerms(parseTermsCatalog(termsCatalog),term,limit) : [];
  if(terms.length) await readTermsAuthority(event,connection,termsCatalog);
  lists.splice(2, 0, terms.map<KnowledgeSource>(row=>({kind:'terms',id:row.id,version:row.version,content:[row.title,...row.blocks].join('\n')})).filter(row=>Buffer.byteLength(row.content,'utf8')<=65536));
  // 跨所有来源类别轮询（round-robin）抽取，避免单一类别占满前 `limit` 个候选槽位。
  const output: KnowledgeSource[] = [];
  for (let i = 0; output.length < limit && lists.some(list=>i<list.length); i++) {
    for (const list of lists) if (list[i] && output.length < limit) output.push(list[i]!);
  }
  return output;
}

/** Reload index candidates from live business tables; stale or invisible rows are omitted. */
// 校验并过滤候选来源列表后从实时业务表/条款权威回查最新正文，仅保留权限可见且内容指纹完全匹配的条目。
export async function hydrateKnowledgeSources(event: H3Event, connection: oracledb.Connection, input: unknown, options:{lockTerms?:boolean; scope?:KnowledgeFilter}={}): Promise<KnowledgeSource[]> {
  const actor = v2Auth(event);
  const scope = options.scope ?? publicKnowledge;
  if (!Array.isArray(input) || input.length > 20) v2BadRequest('知识来源参数错误');
  // 1. 解析并去重候选引用，静默过滤不符合当前作用域或审批类别白名单的条目。
  const candidates: IndexedSource[] = [];
  const seen = new Set<string>();
  for (const value of input) {
    const candidate = parseKnowledgeReference(value);
    if (!candidate) v2BadRequest('知识来源参数错误');
    const key = `${candidate.kind}:${candidate.id}`;
    if (seen.has(key)) v2BadRequest('知识来源参数错误');
    seen.add(key);
    if (candidate.kind === 'group_knowledge_doc') {
      if (scope.kind !== 'group' || candidate.group_id !== scope.groupId || !canReadKnowledgeDocuments(event) ||
          (scope.categories && !scope.categories.has('group-knowledge-document'))) continue;
    } else if (scope.kind === 'group' && (!isGroupKnowledgeKind(candidate.kind) ||
        (scope.categories && !scope.categories.has(candidate.kind === 'group_post' ? 'group-post' : 'group-comment')))) continue;
    if (scope.kind === 'personal' && candidate.kind !== 'post') continue;
    candidates.push(candidate);
  }
  if (scope.kind === 'group' && scope.groupId !== null && (scope.categories || candidates.some(item => item.kind === 'group_knowledge_doc'))) {
    await requireCurrentKnowledgeActor(event, connection, scope.groupId);
    if (candidates.some(item => item.kind === 'group_knowledge_doc')) await requireGroupKnowledgeDocsSchema(connection);
  }
  // 2. 批量校验并水合站务条款候选（写事务复核时通过 `lockTerms` 对条款权威行加锁）。
  const terms=candidates.filter(candidate=>candidate.kind==='terms');
  let hydratedTerms:ReturnType<typeof hydratePublicTerms>=[];
  if(terms.length) {
    await readTermsAuthority(event,connection,termsCatalog,{lock:options.lockTerms===true});
    hydratedTerms=hydratePublicTerms(parseTermsCatalog(termsCatalog),terms.map(ref=>({kind:'terms',id:ref.id,version:ref.version})));
  }
  // 3. 逐条从业务表回查最新记录并重新计算 SHA-256 指纹，仅版本严格一致的条目进入最终结果。
  const output: KnowledgeSource[] = [];
  for (const candidate of candidates) {
    if (candidate.kind === 'group_knowledge_doc') {
      if (scope.groupId === null) continue;
      const document = await hydrateKnowledgeDocument(event, connection, scope.groupId, candidate);
      if (document) output.push(document);
      continue;
    }
    if(candidate.kind==='terms') {
      const term=hydratedTerms.find(row=>row.id===candidate.id && row.version===candidate.version);
      if(term) {
        const content=[term.title,...term.blocks].join('\n');
        if(Buffer.byteLength(content,'utf8')<=65536) output.push({kind:'terms',id:term.id,version:term.version,content});
      }
      continue;
    }
    const sql = scope.kind === 'personal' ? scopedKnowledgeSql.personal_post
      : scope.kind === 'group' && isGroupKnowledgeKind(candidate.kind) ? scopedKnowledgeSql[candidate.kind]
      : isGroupKnowledgeKind(candidate.kind)
      ? groupSourceQueries[candidate.kind]
      : candidate.kind === 'post'
      ? `SELECT p.post_id AS source_id,p.post_id AS post_id,p.content AS content FROM n_posts p ${activePostAuthor}
         WHERE p.post_id=:source_id AND p.post_id BETWEEN 1 AND :max_id AND p.visibility='public' AND p.is_deleted=0 AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536 AND fn_can_view_post(:viewer_id,p.post_id)=1`
      : `SELECT c.comment_id AS source_id,p.post_id AS post_id,c.content AS content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id
         ${activePostAuthor} ${activeCommentAuthor}
         WHERE c.comment_id=:source_id AND c.is_deleted=0 AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536 AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1
         AND p.post_id BETWEEN 1 AND :max_id
         ${visibleCommentAuthor}`;
    const result = await connection.execute<Record<string, unknown>>(sql, {source_id:candidate.id,viewer_id:actor.userId,max_id:MAX_ID,
      ...(scope.kind === 'group' ? {group_id:scope.groupId} : {})}, {
      outFormat:oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: metadata => metadata.name === 'CONTENT' ? {type:oracledb.STRING} : undefined
    });
    const rows = result.rows ?? [];
    if (rows.length > 1) v2ServerError();
    const row = rows[0];
    if (!row) continue;
    const id = Number(row.SOURCE_ID), postId = Number(row.POST_ID), content = row.CONTENT;
    const groupId = isGroupKnowledgeKind(candidate.kind) ? Number(row.GROUP_ID) : undefined;
    if (!validId(id) || id !== candidate.id || !validId(postId) ||
        ((candidate.kind === 'post' || candidate.kind === 'group_post') && postId !== id) ||
        typeof content !== 'string' || !content.isWellFormed()) v2ServerError();
    if (isGroupKnowledgeKind(candidate.kind) && (scope.kind === 'group' ? groupId !== scope.groupId : !validId(groupId))) v2ServerError();
    if (!content || Buffer.byteLength(content,'utf8') > 65536) continue;
    const version = sourceVersion(candidate.kind,id,postId,content);
    if (version === candidate.version) output.push({kind:candidate.kind,id,post_id:postId,content,version,...(groupId === undefined ? {} : {group_id:groupId})});
  }
  return output;
}
