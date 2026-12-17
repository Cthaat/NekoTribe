/**
 * 受审批群组知识文档（group-document）及受审批群组内容（legacy group）的检索与重建模块。
 * 核心安全不变量：任何外部嵌入调用、向量检索与索引发布均强绑定本地离线审批文件，
 * 在出站嵌入与落盘前后反复核对审批摘要/模型指纹/凭据未在途变更，并通过 Oracle 只读快照校验查看者成员权限与源版本新鲜度。
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { configuredB23Authority } from '../../server/database/b23-authority.mjs';
import { chunkSize, chunkOverlap, credential, documentEmbeddingFingerprint, embeddingBatch, profileFingerprint, readProfile, verificationText } from './config.mjs';
import { assertMatchingProbe, embed } from './embedding.mjs';
import { approvedGroupCapability, documentCapability, documentId, documentKind, documentVersion, readableDocument } from './group-doc-contract.mjs';
import { openReadOnlySnapshot, readApprovedGroupPage } from './oracle.mjs';
import { indexStore } from './qdrant.mjs';
import { withActivationLock } from './lifecycle.mjs';

// 审批标签格式、分页大小及关联活跃群组的文档基线查询
const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const pageSize = 20;
const readDocs = 'SELECT d.doc_id,d.revision,d.title,d.content FROM n_group_knowledge_docs d INNER JOIN n_groups g ' +
  'ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0 WHERE d.group_id=:group_id';

/**
 * 读取并严格校验当前审批文件与目标配置文件的一致性。
 * 验证绝对路径、6 字段精确结构、数据类别（文档或群组帖子+评论）、去重群组白名单（<=128）
 * 以及嵌入模型指纹匹配，返回包含审批原文 SHA-256 摘要与解析后 API Key 的快照。
 */
async function currentApproval(profilePath, legacy = false) {
  const path = legacy ? process.env.AI_B23_KNOWLEDGE_GROUP_EMBEDDING_APPROVAL_FILE
    : process.env.AI_B23_KNOWLEDGE_DOC_EMBEDDING_APPROVAL_FILE;
  if (!path || !isAbsolute(path) || !profilePath || !isAbsolute(profilePath)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const profile = await readProfile(profilePath, legacy ? 'group' : 'group-document');
  const bytes = await readFile(path);
  if (bytes.length > 16384) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const approval = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
  if (!approval || Object.keys(approval).length !== 6) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const {bindingId,approvalGeneration,purpose,dataCategory,dataCategories,groupIds,embeddingFingerprint} = approval;
  const categoriesMatch = legacy
    ? Array.isArray(dataCategories) && dataCategories.length === 2 &&
      dataCategories.includes('group-post') && dataCategories.includes('group-comment')
    : dataCategory === 'group-knowledge-document';
  if (typeof bindingId !== 'string' || !label.test(bindingId) || typeof approvalGeneration !== 'string' ||
      !label.test(approvalGeneration) || purpose !== 'knowledge_index_embedding' || !categoriesMatch ||
      !Array.isArray(groupIds) || !groupIds.length || groupIds.length > 128 || !groupIds.every(documentId) ||
      new Set(groupIds).size !== groupIds.length || embeddingFingerprint !== documentEmbeddingFingerprint(profile)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const apiKey = profile.keyEnv ? credential(process.env[profile.keyEnv]) : undefined;
  return { profile, legacy, groups:new Set(groupIds), digest:createHash('sha256').update(bytes).digest('hex'), apiKey };
}

/** 复核审批文件内容、凭据及配置文件指纹与操作开始时完全一致，防止审批在任务执行期间被撤销或篡改。 */
async function requireSameApproval(profilePath, prior, signal) {
  const current = await currentApproval(profilePath,prior.legacy);
  if (current.digest !== prior.digest || current.apiKey !== prior.apiKey ||
      profileFingerprint(current.profile) !== profileFingerprint(prior.profile)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  signal?.throwIfAborted();
}

/** 在 Oracle 只读事务快照中执行查询回调；文档模式下先通过 B2.3 权威只读探针断言文档表结构已就绪。 */
async function withSnapshot(signal, action, requireDocumentSchema = true) {
  const {connection,options} = await openReadOnlySnapshot(signal);
  try {
    if (requireDocumentSchema) {
      const authority = await configuredB23Authority();
      if (!authority) throw Error('DOCUMENT_SCHEMA_UNAVAILABLE');
      // 仅向 schema 校验器暴露限制为 SELECT 语句的只读执行器
      await authority.assertSchemaReady({ async execute(sql, binds = {}) {
        if (!/^SELECT\b/i.test(sql.trim())) throw Error('DOCUMENT_SCHEMA_UNAVAILABLE');
        return connection.execute(sql, binds, options);
      } });
    }
    return await action(connection, options);
  } finally { await connection.close(); }
}

/** 校验查看者是目标活跃未删除群组中的活跃成员且账号处于启用状态，否则以 DOCUMENT_INDEX_FORBIDDEN 拒绝。 */
async function requireViewer(connection, options, group, viewer) {
  const {rows} = await connection.execute(
    `SELECT g.group_id FROM n_groups g
     JOIN n_group_members m ON m.group_id=g.group_id AND m.status='active' AND m.user_id=:viewer_id
     JOIN n_users u ON u.user_id=m.user_id AND u.is_active=1 AND u.status='active'
     WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0`,
    {group_id:group,viewer_id:viewer}, options);
  if (rows?.length !== 1) throw Error('DOCUMENT_INDEX_FORBIDDEN');
}

/** 校验数据库文档行字段合法性并拼装标准元数据与用于嵌入的“标题+正文”文本。 */
function checkedRow(row, group) {
  const {DOC_ID:id,REVISION:revision,TITLE:title,CONTENT:content} = row;
  if (!documentId(id) || !documentId(revision) || !readableDocument(title,content)) throw Error('INVALID_DOCUMENT_ROW');
  return {kind:documentKind,group_id:group,doc_id:id,revision,version:documentVersion(group,id,revision,title,content),
    text:title+'\n'+content};
}

/** 按群组、文档 ID 与修订号反查数据库，仅当当前记录存在且内容哈希仍与候选引用一致时返回。 */
async function findDocument(connection, options, reference) {
  const {rows} = await connection.execute(readDocs+' AND d.doc_id=:doc_id AND d.revision=:revision',
    {group_id:reference.group_id,doc_id:reference.doc_id,revision:reference.revision}, options);
  if (!rows || rows.length > 1) throw Error('INVALID_DOCUMENT_ROW');
  if (!rows[0]) return null;
  const current = checkedRow(rows[0],reference.group_id);
  return current.version === reference.version ? current : null;
}

/** 受审批保护的嵌入调用：发包前后双检审批未变更，并在出站前打印审计日志。 */
async function approvedEmbed(path, approval, strings, signal) {
  await requireSameApproval(path,approval,signal);
  // Record the attempt before the outbound request, including when approval changes in flight.
  console.info(JSON.stringify({event:approval.legacy ? 'group-knowledge-embedding' : 'knowledge-document-embedding',inputs:strings.length}));
  const result = await embed(approval.profile,strings,{signal,apiKey:approval.apiKey});
  await requireSameApproval(path,approval,signal);
  return result;
}

/**
 * 检索受审批群组内容（group_post / group_comment）。
 * 流程：审批与群组白名单检查 → Qdrant marker 审批溯源与点数校验 → 首次查看者鉴权 →
 * 受审批查询嵌入与探针比对 → Qdrant 过滤检索 → 二次查库复核成员权限并剔除已变更/删除的过期命中 → 终检审批一致性。
 */
export async function searchApprovedGroup({query,limit,groupId,viewerId}, signal, path) {
  const approval = await currentApproval(path,true);
  if (!approval.groups.has(groupId)) throw Error('GROUP_INDEX_UNAPPROVED');
  const store = indexStore(approval.profile);
  // 确认当前激活集合确由本次审批文件签发构建且点数完整，阻断未审批集合被检索
  const {points,vector:storedProbe,approval:publishedApproval} = await store.readEmbeddingMarker(signal);
  if (publishedApproval !== approval.digest || !await store.hasExpectedPoints(points,signal)) {
    throw Error('INDEX_APPROVAL_PROVENANCE_UNAVAILABLE');
  }
  await withSnapshot(signal,(connection,options)=>requireViewer(connection,options,groupId,viewerId),false);
  const [probe,vector] = await approvedEmbed(path,approval,[verificationText,query],signal);
  assertMatchingProbe(approval.profile,storedProbe,probe);
  const hits = await store.searchGroup(vector,limit,signal,groupId);
  // 检索后再次校验查看者权限与每条命中源的实时版本，避免返回已删改内容或在途失权数据
  const candidates = await withSnapshot(signal,async (connection,options)=>{
    await requireViewer(connection,options,groupId,viewerId);
    const current = [];
    for (const hit of hits) {
      if (await findApprovedLegacySource(connection,options,{...hit,group_id:groupId})) current.push(hit);
    }
    return current;
  },false);
  await requireSameApproval(path,approval,signal);
  return {version:1,capability:approvedGroupCapability,group_id:groupId,candidates};
}

/**
 * 检索受审批群组知识文档（group_knowledge_doc）。
 * 与 searchApprovedGroup 采用相同的审批溯源、双重权限校验与文档实时版本回查流程。
 */
export async function searchGroupDocuments({query,limit,groupId,viewerId}, signal) {
  const path = process.env.AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE;
  const approval = await currentApproval(path);
  if (!approval.groups.has(groupId)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const store = indexStore(approval.profile);
  const {points,vector:storedProbe,approval:publishedApproval} = await store.readEmbeddingMarker(signal);
  if (publishedApproval !== approval.digest || !await store.hasExpectedPoints(points,signal)) {
    throw Error('INDEX_APPROVAL_PROVENANCE_UNAVAILABLE');
  }
  await withSnapshot(signal,(connection,options)=>requireViewer(connection,options,groupId,viewerId));
  const [probe,vector] = await approvedEmbed(path,approval,[verificationText,query],signal);
  assertMatchingProbe(approval.profile,storedProbe,probe);
  const hits = await store.searchDocuments(vector,limit,signal,groupId);
  const candidates = await withSnapshot(signal,async (connection,options)=>{
    await requireViewer(connection,options,groupId,viewerId);
    const current = [];
    for (const ref of hits) if (await findDocument(connection,options,ref)) current.push(ref);
    return current;
  });
  await requireSameApproval(path,approval,signal);
  return {version:1,capability:documentCapability,group_id:groupId,candidates};
}

/** 按滑动窗口切分文档文本；限制单个文档最多 103 片（chunk 0..102），超限视为异常行拒绝。 */
function chunks(text) {
  const characters = Array.from(text), output = [];
  for (let offset=0, chunk=0; offset<characters.length; offset+=chunkSize-chunkOverlap, chunk++) {
    const value = characters.slice(offset,offset+chunkSize).join('');
    if (chunk>102) throw Error('INVALID_DOCUMENT_ROW');
    if (value.trim()) output.push({chunk,value});
    if (offset+chunkSize>=characters.length) break;
  }
  return output;
}

/** 加锁重建群组知识文档索引并原子切换至 AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE（要求候选路径与激活路径分离）。 */
export async function rebuildGroupDocuments(path,signal) {
  const active = process.env.AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE;
  if (!active || !isAbsolute(active) || active === path) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  return withActivationLock(active,()=>buildAndActivate(path,active,signal));
}

/** 加锁重建受审批群组内容索引并原子切换至指定激活路径。 */
export async function rebuildApprovedGroup(path,active,signal) {
  if (!active || path === active) throw Error('GROUP_INDEX_UNAPPROVED');
  return withActivationLock(active,()=>buildAndActivate(path,active,signal,true));
}

/** 按精确 ID 反查受审批群组帖子或评论，核对其版本摘要未变。 */
async function findApprovedLegacySource(connection,options,ref) {
  const [source] = await readApprovedGroupPage(connection,options,ref.kind,ref.group_id,ref.id-1,ref.id);
  return source?.version === ref.version ? source : null;
}

/** 按游标分批读取单个群组的一页文档或群组帖子/评论。 */
async function readPage(signal,group,kind,after,legacy) {
  return withSnapshot(signal,async (connection,options)=>{
    if (legacy) return readApprovedGroupPage(connection,options,kind,group,after);
    const {rows} = await connection.execute(readDocs+
      ' AND d.doc_id>:after_id ORDER BY d.doc_id FETCH FIRST :page_size ROWS ONLY',
    {group_id:group,after_id:after,page_size:pageSize},options);
    if (!rows || rows.length>pageSize) throw Error('INVALID_DOCUMENT_ROW');
    return rows.map(row=>checkedRow(row,group));
  },!legacy);
}

/** 按群组 ID 升序与主键单调游标枚举所有受审批范围内的源记录，保证遍历确定性并防止游标倒退。 */
async function* approvedSources(signal,groups,legacy) {
  for (const group of [...groups].sort((a,b)=>a-b)) {
    for (const kind of (legacy ? ['group_post','group_comment'] : [documentKind])) {
      let after = 0;
      for (;;) {
        const rows = await readPage(signal,group,kind,after,legacy);
        if (!rows.length) break;
        for (const row of rows) {
          const id = legacy ? row.id : row.doc_id;
          if (!documentId(id) || id <= after) throw Error('INVALID_SOURCE_ROW');
          after = id;
          yield row;
        }
      }
    }
  }
}

/**
 * 执行受审批索引的全量构建与原子激活。
 * 逐源分批嵌入前及写入 Qdrant 前均复核数据库源版本未变（防并发修改产生脏向量），
 * 写完后写入带审批摘要的封口 marker 并核对总点数，最后经临时文件原子重命名发布激活配置。
 */
async function buildAndActivate(path,active,signal,legacy=false) {
  const approval = await currentApproval(path,legacy);
  const store = indexStore(approval.profile);
  const [probe] = await approvedEmbed(path,approval,[verificationText],signal);
  await store.create(signal);
  let sources = 0, points = 0;
  const snapshot = createHash('sha256');
  for await (const {text,...ref} of approvedSources(signal,approval.groups,legacy)) {
    // 跳过空文本或超过 UTF-8 字节上限的记录（文档额外预留 256B 标题 + 1B 换行符）
    if (!text || Buffer.byteLength(text,'utf8') > (legacy ? 65536 : 65793)) continue;
    const parts = chunks(text);
    const verify = ()=>withSnapshot(signal,(connection,options)=>legacy
      ? findApprovedLegacySource(connection,options,ref) : findDocument(connection,options,ref),!legacy);
    const staged = [];
    for (let i=0; i<parts.length; i+=embeddingBatch-1) {
      const batch = parts.slice(i,i+embeddingBatch-1);
      // 每次调用外部嵌入模型前校验源记录未被删除或篡改
      if (!await verify()) throw Error('INDEX_SOURCE_CHANGED');
      const [batchProbe,...vectors] = await approvedEmbed(path,approval,[verificationText,...batch.map(part=>part.value)],signal);
      assertMatchingProbe(approval.profile,probe,batchProbe);
      staged.push(...batch.map(({chunk},index)=>({
        id:randomUUID(),vector:vectors[index],payload:{...ref,chunk,scope:approval.profile.scope,
          ...(legacy ? {} : {capability:documentCapability})}
      })));
    }
    // 整条源记录写入 Qdrant 前做终检，确保写入点集与数据库当前版本严格一致
    if (!await verify()) throw Error('INDEX_SOURCE_CHANGED');
    await requireSameApproval(path,approval,signal);
    if (staged.length) await store.upsert(staged,signal);
    points += staged.length;
    snapshot.update(ref.version);
    sources++;
  }
  await requireSameApproval(path,approval,signal);
  await store.seal(points,probe,snapshot.digest('hex'),signal,approval.digest);
  if (!await store.hasExpectedPoints(points,signal)) throw Error('INDEX_INCOMPLETE');
  // 独占创建 0600 临时文件并在重命名发布前最后一次核对审批未撤回，确保激活文件切换原子可靠
  const temporary = active + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary,JSON.stringify(approval.profile)+'\n',{flag:'wx',mode:0o600});
    await requireSameApproval(path,approval,signal);
    await rename(temporary,active);
  } finally { await rm(temporary,{force:true}); }
  return {sources,points,capability:legacy ? approvedGroupCapability : documentCapability};
}
